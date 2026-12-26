import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  ipcChannels,
  type HostWorkbenchState,
  type PreparedRemoteFileDrag,
  type RemoteDirectoryEntry,
  type RemoteDirectoryListing,
  type RemoteEntriesUploadResult,
  type RemoteFileContent,
  type RemoteFileDownloadResult,
  type RemoteGitChange,
  type RemoteGitCommit,
  type RemoteGitCommitContent,
  type RemoteGitCommitFile,
  type RemoteGitDiff,
  type RemoteGitStatus,
} from "../../../shared/contracts";
import {
  openWorkbenchItem,
  removeWorkbenchItems,
} from "../workbench/workbench-state";
import type { GitSidebarState, RemoteExplorerState, WorkbenchDocumentState } from "../workbench";
import {
  activeWorkbenchHistoryView,
  errorMessage,
  newWorkbenchItemId,
  paneIdContainingItem,
  sameWorkbenchHistoryView,
  workbenchHistoryViewForItem,
  workbenchKindForPath,
  workspaceHistoryState,
  type WorkbenchHistoryView,
  type WorkspaceRoute,
} from "./workspace-helpers";

export interface UseRemoteWorkbenchOpsParams {
  invoke: <T>(channel: string, payload?: unknown) => Promise<T>;
  commitWorkbench: (state: HostWorkbenchState) => void;
  readRemoteDirectory: (hostId: string, path?: string) => Promise<RemoteDirectoryListing>;
  workbenchesRef: MutableRefObject<Record<string, HostWorkbenchState>>;
  workspaceRouteRef: MutableRefObject<WorkspaceRoute>;
  workbenchHistoryViewRef: MutableRefObject<WorkbenchHistoryView | undefined>;
  explorerRequestSequence: MutableRefObject<Map<string, number>>;
  gitRequestSequence: MutableRefObject<Map<string, number>>;
  documentRequestSequence: MutableRefObject<Map<string, symbol>>;
  failedGraphRevisions: MutableRefObject<Map<string, string>>;
  gitStates: Record<string, GitSidebarState>;
  setExplorerStates: Dispatch<SetStateAction<Record<string, RemoteExplorerState>>>;
  setGitStates: Dispatch<SetStateAction<Record<string, GitSidebarState>>>;
  setDocumentStates: Dispatch<SetStateAction<Record<string, WorkbenchDocumentState>>>;
}

export function useRemoteWorkbenchOps({
  invoke,
  commitWorkbench,
  readRemoteDirectory,
  workbenchesRef,
  workspaceRouteRef,
  workbenchHistoryViewRef,
  explorerRequestSequence,
  gitRequestSequence,
  documentRequestSequence,
  failedGraphRevisions,
  gitStates,
  setExplorerStates,
  setGitStates,
  setDocumentStates,
}: UseRemoteWorkbenchOpsParams) {
  const browseRemoteDirectory = useCallback(async (hostId: string, path?: string): Promise<void> => {
    const sequence = (explorerRequestSequence.current.get(hostId) ?? 0) + 1;
    explorerRequestSequence.current.set(hostId, sequence);
    setExplorerStates((current) => ({
      ...current,
      [hostId]: {
        ...current[hostId],
        requestedPath: path,
        loading: true,
        error: undefined,
      },
    }));
    try {
      // Always pass the saved host ID. The main process validates its account and port
      // before choosing local filesystem access or SSH for both Files and Code.
      const listing = await readRemoteDirectory(hostId, path);
      if (explorerRequestSequence.current.get(hostId) !== sequence) return;
      setExplorerStates((current) => ({
        ...current,
        [hostId]: { requestedPath: listing.path, listing, loading: false },
      }));
      const currentWorkbench = workbenchesRef.current[hostId];
      if (currentWorkbench && currentWorkbench.toolSidebar.explorerPath !== listing.path) {
        commitWorkbench({
          ...currentWorkbench,
          toolSidebar: { ...currentWorkbench.toolSidebar, explorerPath: listing.path },
        });
      }
    } catch (reason) {
      if (explorerRequestSequence.current.get(hostId) !== sequence) return;
      setExplorerStates((current) => ({
        ...current,
        [hostId]: {
          ...current[hostId],
          requestedPath: path ?? current[hostId]?.listing?.path,
          loading: false,
          error: errorMessage(reason) || "Directory read failed",
        },
      }));
    }
  }, [commitWorkbench, explorerRequestSequence, readRemoteDirectory, setExplorerStates, workbenchesRef]);

  const inspectRemoteGit = useCallback(async (
    hostId: string,
    directory: string,
    historyOffset = 0,
    historyRef?: string,
  ): Promise<void> => {
    const sequence = (gitRequestSequence.current.get(hostId) ?? 0) + 1;
    gitRequestSequence.current.set(hostId, sequence);
    setGitStates((current) => ({
      ...current,
      [hostId]: {
        ...current[hostId],
        requestedDirectory: directory,
        loading: true,
        error: undefined,
      },
    }));
    try {
      const status = await window.moshi.invoke<RemoteGitStatus>(ipcChannels.remoteGitInspect, {
        hostId,
        directory,
        ...(historyOffset ? { historyOffset } : {}),
        ...(historyRef ? { historyRef } : {}),
      });
      if (!status || typeof status.directory !== "string" || !Array.isArray(status.changes)) {
        throw new Error("Git inspection returned an invalid response");
      }
      if (gitRequestSequence.current.get(hostId) !== sequence) return;
      setGitStates((current) => {
        const previous = current[hostId]?.status;
        const nextStatus = historyOffset > 0
          && previous
          && previous?.repositoryPath === status.repositoryPath
          && previous.historyRef === status.historyRef
          ? {
              ...status,
              commits: [...new Map(
                [...previous.commits, ...status.commits].map((commit) => [commit.hash, commit]),
              ).values()],
            }
          : status;
        return {
          ...current,
          [hostId]: { requestedDirectory: status.directory, status: nextStatus, loading: false },
        };
      });
      const currentWorkbench = workbenchesRef.current[hostId];
      // Like the Explorer: only a new folder is saved, not every refresh, history page or branch switch.
      if (currentWorkbench && (currentWorkbench.toolSidebar.gitDirectory !== status.directory
        || currentWorkbench.toolSidebar.gitRepositoryPath !== status.repositoryPath)) {
        commitWorkbench({
          ...currentWorkbench,
          toolSidebar: {
            ...currentWorkbench.toolSidebar,
            gitDirectory: status.directory,
            gitRepositoryPath: status.repositoryPath,
          },
        });
      }
    } catch (reason) {
      if (gitRequestSequence.current.get(hostId) !== sequence) return;
      setGitStates((current) => ({
        ...current,
        [hostId]: {
          ...current[hostId],
          requestedDirectory: directory,
          loading: false,
          error: errorMessage(reason),
        },
      }));
    }
  }, [commitWorkbench, gitRequestSequence, setGitStates, workbenchesRef]);

  const readWorkbenchDocument = useCallback(async (
    hostId: string,
    item: HostWorkbenchState["items"][number],
  ): Promise<void> => {
    if (item.kind === "terminal") return;
    // History can reopen the same id after its previous request was pruned.
    const sequence = Symbol();
    documentRequestSequence.current.set(item.id, sequence);
    setDocumentStates((current) => ({
      ...current,
      [item.id]: { ...current[item.id], loading: true, error: undefined },
    }));
    try {
      if (item.kind === "git-commit" || item.kind === "git-graph") {
        if (!item.repositoryPath) throw new Error("Git repository identity is missing");
        if (!item.revision && item.kind === "git-graph") {
          setDocumentStates((current) => ({ ...current, [item.id]: { loading: false } }));
          return;
        }
        if (!item.revision) throw new Error("Git commit identity is missing");
        const commit = await window.moshi.invoke<RemoteGitCommitContent>(ipcChannels.remoteGitCommitRead, {
          hostId,
          repositoryPath: item.repositoryPath,
          revision: item.revision,
        });
        if (!commit || typeof commit.content !== "string") {
          throw new Error("Git commit returned an invalid response");
        }
        if (documentRequestSequence.current.get(item.id) !== sequence) return;
        setDocumentStates((current) => ({
          ...current,
          [item.id]: { loading: false, commit },
        }));
        return;
      }
      if (!item.path) throw new Error("Remote document path is missing");
      if (item.kind === "git-diff") {
        if (!item.repositoryPath) throw new Error("Git repository path is missing");
        const diff = await window.moshi.invoke<RemoteGitDiff>(ipcChannels.remoteGitDiffRead, {
          hostId,
          repositoryPath: item.repositoryPath,
          path: item.path,
          ...(item.revision ? { revision: item.revision } : {}),
        });
        if (!diff || typeof diff.content !== "string") {
          throw new Error("Git diff returned an invalid response");
        }
        if (documentRequestSequence.current.get(item.id) !== sequence) return;
        setDocumentStates((current) => ({
          ...current,
          [item.id]: { loading: false, diff },
        }));
        return;
      }
      const file = await window.moshi.invoke<RemoteFileContent>(ipcChannels.remoteFileRead, {
        hostId,
        path: item.path,
      });
      if (!file || typeof file.kind !== "string") {
        throw new Error("Remote file returned an invalid response");
      }
      if (documentRequestSequence.current.get(item.id) !== sequence) return;
      setDocumentStates((current) => ({
        ...current,
        [item.id]: { loading: false, file },
      }));
    } catch (reason) {
      if (documentRequestSequence.current.get(item.id) !== sequence) return;
      if (item.kind === "git-graph" && item.revision) failedGraphRevisions.current.set(item.id, item.revision);
      setDocumentStates((current) => ({
        ...current,
        [item.id]: { ...current[item.id], loading: false, error: errorMessage(reason) },
      }));
    }
  }, [documentRequestSequence, failedGraphRevisions, setDocumentStates]);

  const commitWorkbenchNavigation = useCallback((
    previousState: HostWorkbenchState,
    nextState: HostWorkbenchState,
    itemId: string,
  ): void => {
    commitWorkbench(nextState);
    const route = workspaceRouteRef.current;
    if (route.mode !== "terminal" || route.bot || route.dailyChat) return;

    const nextView = workbenchHistoryViewForItem(nextState, itemId);
    if (!nextView) return;
    const previousView = activeWorkbenchHistoryView(previousState, nextView.paneId);
    if (previousView && !sameWorkbenchHistoryView(workbenchHistoryViewRef.current, previousView)) {
      workbenchHistoryViewRef.current = previousView;
      window.history.replaceState(workspaceHistoryState(route, previousView), "");
    }
    if (sameWorkbenchHistoryView(workbenchHistoryViewRef.current, nextView)) return;
    workbenchHistoryViewRef.current = nextView;
    window.history.pushState(workspaceHistoryState(route, nextView), "");
  }, [commitWorkbench, workbenchHistoryViewRef, workspaceRouteRef]);

  const restoreWorkbenchHistoryView = useCallback((view: WorkbenchHistoryView): boolean => {
    const current = workbenchesRef.current[view.hostId];
    if (!current) return false;
    const next = openWorkbenchItem(current, view.item, view.paneId);
    commitWorkbench(next);
    if (view.item.kind !== "terminal") {
      void readWorkbenchDocument(view.hostId, view.item);
    }
    return true;
  }, [commitWorkbench, readWorkbenchDocument, workbenchesRef]);

  const openRemoteFile = useCallback((hostId: string, entry: RemoteDirectoryEntry): void => {
    if (entry.kind === "directory") {
      void browseRemoteDirectory(hostId, entry.path);
      return;
    }
    const current = workbenchesRef.current[hostId];
    if (!current) return;
    const existing = current.items.find((item) => item.kind !== "terminal"
      && item.kind !== "git-diff"
      && item.path === entry.path);
    const item = existing ?? {
      id: newWorkbenchItemId("file"),
      kind: workbenchKindForPath(entry.path),
      title: entry.name,
      path: entry.path,
      readOnly: true,
    };
    const next = openWorkbenchItem(current, item);
    commitWorkbenchNavigation(current, next, item.id);
  }, [browseRemoteDirectory, commitWorkbenchNavigation, workbenchesRef]);

  /** A path ⌘-clicked in a terminal: open the file in that host's workbench at the line. */
  const openFileAtLine = useCallback((hostId: string, path: string, line?: number, _column?: number): void => {
    const current = workbenchesRef.current[hostId];
    if (!current) return;
    const existing = current.items.find((item) => item.kind !== "terminal"
      && item.kind !== "git-diff"
      && item.path === path);
    const name = path.slice(path.lastIndexOf("/") + 1) || path;
    const base = existing ?? {
      id: newWorkbenchItemId("file"),
      kind: workbenchKindForPath(path),
      title: name,
      path,
      readOnly: true,
    };
    const { line: _previous, ...rest } = base;
    const item = line ? { ...rest, line } : rest;
    const next = openWorkbenchItem(current, item);
    commitWorkbenchNavigation(current, next, item.id);
  }, [commitWorkbenchNavigation, workbenchesRef]);

  const uploadRemoteFiles = useCallback(async (
    hostId: string,
    files: File[],
    remoteDirectory: string,
  ): Promise<void> => {
    for (const file of files) {
      const localPath = window.moshi.getPathForFile(file);
      if (!localPath) throw new Error("The dropped item is not a local file");
      await invoke(ipcChannels.remoteFileUpload, { hostId, localPath, remoteDirectory });
    }
    await browseRemoteDirectory(hostId, remoteDirectory);
  }, [browseRemoteDirectory, invoke]);

  const downloadRemoteFile = useCallback(async (
    hostId: string,
    entry: RemoteDirectoryEntry,
  ): Promise<RemoteFileDownloadResult> => invoke<RemoteFileDownloadResult>(
    ipcChannels.remoteFileDownload,
    { hostId, remotePath: entry.path, kind: entry.kind === "directory" ? "directory" : "file" },
  ), [invoke]);

  const uploadRemoteEntries = useCallback(async (
    hostId: string,
    remoteDirectory: string,
  ): Promise<RemoteEntriesUploadResult> => {
    const result = await invoke<RemoteEntriesUploadResult>(
      ipcChannels.remoteEntriesUpload,
      { hostId, remoteDirectory },
    );
    if (result.status === "completed") await browseRemoteDirectory(hostId, remoteDirectory);
    return result;
  }, [browseRemoteDirectory, invoke]);

  const deleteRemoteEntry = useCallback(async (
    hostId: string,
    entry: RemoteDirectoryEntry,
  ): Promise<void> => {
    await invoke(ipcChannels.remoteEntryDelete, { hostId, remotePath: entry.path });
    const directory = workbenchesRef.current[hostId]?.toolSidebar.explorerPath;
    await browseRemoteDirectory(hostId, directory);
  }, [browseRemoteDirectory, invoke, workbenchesRef]);

  const prepareRemoteFileDrag = useCallback(async (
    hostId: string,
    entry: RemoteDirectoryEntry,
  ): Promise<PreparedRemoteFileDrag> => invoke<PreparedRemoteFileDrag>(
    ipcChannels.remoteFileDragPrepare,
    { hostId, remotePath: entry.path, kind: entry.kind === "directory" ? "directory" : "file" },
  ), [invoke]);

  const openGitChange = useCallback((hostId: string, change: RemoteGitChange): void => {
    const current = workbenchesRef.current[hostId];
    const status = gitStates[hostId]?.status;
    if (!current || !status?.repositoryPath) return;
    const existing = current.items.find((item) => item.kind === "git-diff"
      && item.repositoryPath === status.repositoryPath
      && !item.revision
      && item.path === change.path);
    const item = existing ?? {
      id: newWorkbenchItemId("diff"),
      kind: "git-diff" as const,
      title: `${change.path.split("/").at(-1) ?? change.path} · diff`,
      path: change.path,
      repositoryPath: status.repositoryPath,
      readOnly: true,
    };
    const next = openWorkbenchItem(current, item);
    commitWorkbenchNavigation(current, next, item.id);
  }, [commitWorkbenchNavigation, gitStates, workbenchesRef]);

  const openGitGraph = useCallback((hostId: string, commit?: RemoteGitCommit): void => {
    const current = workbenchesRef.current[hostId];
    const status = gitStates[hostId]?.status;
    if (!current || !status?.repositoryPath) return;
    const withoutLegacyTabs = removeWorkbenchItems(
      current,
      (item) => item.kind === "git-commit" && item.repositoryPath === status.repositoryPath,
    );
    const existing = withoutLegacyTabs.items.find((item) => item.kind === "git-graph"
      && item.repositoryPath === status.repositoryPath);
    const item = existing ?? {
      id: newWorkbenchItemId("git-graph"),
      kind: "git-graph" as const,
      title: `Git Graph · ${status.repositoryPath.split("/").filter(Boolean).at(-1) ?? status.repositoryPath}`,
      path: status.repositoryPath,
      repositoryPath: status.repositoryPath,
      readOnly: true,
    };
    const selectedItem = commit ? { ...item, revision: commit.hash } : item;
    const next = openWorkbenchItem(withoutLegacyTabs, selectedItem);
    commitWorkbenchNavigation(current, next, selectedItem.id);
    if (commit) void readWorkbenchDocument(hostId, selectedItem);
  }, [commitWorkbenchNavigation, gitStates, readWorkbenchDocument, workbenchesRef]);

  const selectGitGraphCommit = useCallback((
    hostId: string,
    graphItem: HostWorkbenchState["items"][number],
    commit: RemoteGitCommit,
  ): void => {
    const current = workbenchesRef.current[hostId];
    if (!current || graphItem.kind !== "git-graph") return;
    const selectedItem = { ...graphItem, revision: commit.hash };
    const next = openWorkbenchItem(current, selectedItem);
    commitWorkbenchNavigation(current, next, selectedItem.id);
    void readWorkbenchDocument(hostId, selectedItem);
  }, [commitWorkbenchNavigation, readWorkbenchDocument, workbenchesRef]);

  const openGitCommitFile = useCallback((
    hostId: string,
    graphItem: HostWorkbenchState["items"][number],
    commit: RemoteGitCommit,
    file: RemoteGitCommitFile,
  ): void => {
    const current = workbenchesRef.current[hostId];
    if (!current || !graphItem.repositoryPath) return;
    const existing = current.items.find((item) => item.kind === "git-diff"
      && item.repositoryPath === graphItem.repositoryPath
      && item.revision === commit.hash
      && item.path === file.path);
    const item = existing ?? {
      id: newWorkbenchItemId("commit-diff"),
      kind: "git-diff" as const,
      title: `${file.path.split("/").at(-1) ?? file.path} · ${commit.shortHash}`,
      path: file.path,
      repositoryPath: graphItem.repositoryPath,
      revision: commit.hash,
      readOnly: true,
    };
    const next = openWorkbenchItem(current, item, paneIdContainingItem(current, graphItem.id));
    commitWorkbenchNavigation(current, next, item.id);
  }, [commitWorkbenchNavigation, workbenchesRef]);

  return {
    browseRemoteDirectory,
    inspectRemoteGit,
    readWorkbenchDocument,
    commitWorkbenchNavigation,
    restoreWorkbenchHistoryView,
    openRemoteFile,
    openFileAtLine,
    uploadRemoteFiles,
    downloadRemoteFile,
    uploadRemoteEntries,
    deleteRemoteEntry,
    prepareRemoteFileDrag,
    openGitChange,
    openGitGraph,
    selectGitGraphCommit,
    openGitCommitFile,
  };
}
