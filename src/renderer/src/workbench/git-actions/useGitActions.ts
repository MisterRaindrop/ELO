import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteGitStatus } from "../../../../shared/contracts";
import { gitActionChannels, type GitBranchState, type GitCommitResult, type GitPushResult } from "../../../../shared/git-actions";
import { invokeErrorText, type Invoke } from "./git-actions-client";

export type GitWriteKind = "stage" | "unstage" | "commit" | "push";

export interface GitActionsNotice {
  kind: "error" | "success";
  text: string;
}

export interface GitActionsController {
  branchState?: GitBranchState;
  branchStateError?: string;
  /** The write running now; every write button waits for it. */
  busy?: GitWriteKind;
  notice?: GitActionsNotice;
  setNotice(notice: GitActionsNotice | undefined): void;
  stage(paths: string[] | "all"): Promise<boolean>;
  unstage(paths: string[] | "all"): Promise<boolean>;
  commit(message: string): Promise<GitCommitResult | undefined>;
  push(): Promise<GitPushResult | undefined>;
  refreshBranchState(): void;
}

/**
 * Stage, unstage, commit and push for the repository the Git sidebar shows. One write at a time:
 * while one runs the others wait (the main process refuses a second one too). After each write the
 * sidebar's status is read again; the branch state (upstream, ahead/behind) is read with every new
 * status.
 */
export function useGitActions(options: {
  hostId: string;
  status: RemoteGitStatus;
  invoke: Invoke;
  onRefresh(): void;
}): GitActionsController {
  const { hostId, status, invoke, onRefresh } = options;
  const repositoryPath = status.repositoryPath ?? "";
  const [branchState, setBranchState] = useState<GitBranchState>();
  const [branchStateError, setBranchStateError] = useState<string>();
  const [busy, setBusy] = useState<GitWriteKind>();
  const [notice, setNotice] = useState<GitActionsNotice>();
  const busyRef = useRef(false);
  const generation = useRef(0);
  const target = { hostId, repositoryPath };
  const shown = useRef("");
  shown.current = `${hostId}\0${repositoryPath}`;

  const refreshBranchState = useCallback(() => {
    if (!repositoryPath) return;
    const current = ++generation.current;
    void invoke<GitBranchState>(gitActionChannels.branchState, { hostId, repositoryPath }).then((value) => {
      if (current !== generation.current) return;
      setBranchState(value);
      setBranchStateError(undefined);
    }, (error) => {
      if (current !== generation.current) return;
      setBranchStateError(invokeErrorText(error));
    });
  }, [hostId, invoke, repositoryPath]);

  // Every status read (refresh, a write, a new commit seen) brings the branch state with it.
  useEffect(() => refreshBranchState(), [refreshBranchState, status]);
  useEffect(() => {
    setBranchState(undefined);
    setNotice(undefined);
  }, [hostId, repositoryPath]);

  const write = async <T,>(kind: GitWriteKind, channel: string, payload: Record<string, unknown>): Promise<T | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    const key = shown.current;
    setBusy(kind);
    setNotice(undefined);
    try {
      const result = await invoke<T>(channel, { ...target, ...payload });
      return result ?? (true as T);
    } catch (error) {
      // A failure of the repository no longer shown is not this one's to report.
      if (key === shown.current) setNotice({ kind: "error", text: invokeErrorText(error) });
      return undefined;
    } finally {
      busyRef.current = false;
      setBusy(undefined);
      onRefresh();
    }
  };

  const pathsPayload = (paths: string[] | "all"): Record<string, unknown> => paths === "all" ? { all: true } : { paths };

  return {
    branchState,
    branchStateError,
    busy,
    notice,
    setNotice,
    stage: async (paths) => (await write<boolean>("stage", gitActionChannels.stage, pathsPayload(paths))) !== undefined,
    unstage: async (paths) => (await write<boolean>("unstage", gitActionChannels.unstage, pathsPayload(paths))) !== undefined,
    commit: (message) => write<GitCommitResult>("commit", gitActionChannels.commit, { message }),
    push: () => write<GitPushResult>("push", gitActionChannels.push, {}),
    refreshBranchState,
  };
}
