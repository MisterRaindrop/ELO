import { AsyncLocalStorage } from "node:async_hooks";
import type { DaemonClientRequestMap, DaemonScreenSnapshot, DaemonShellEvent } from "../../daemon/protocol/daemon-protocol";
import type { TerminalSnapshot } from "../../daemon/protocol/terminal-snapshot";
import type { TerminalChunk, TerminalHistoryPageRequest, TerminalHistoryPageResponse, TerminalShellEvent } from "../../shared/contracts";
import { snapshotMetadata, snapshotText } from "./daemon-pty";

export interface TerminalScreenSource {
  captureViewport(atCut: () => number): Promise<TerminalChunk | undefined>;
  readScreenText(historyLines?: number): Promise<string | undefined>;
  getModes(): Promise<DaemonClientRequestMap["screenModes"]["response"] | undefined>;
  subscribeShellEvents(listener: (event: TerminalShellEvent) => void): () => void;
  readHistoryPage(request: TerminalHistoryPageRequest): TerminalHistoryPageResponse | Promise<TerminalHistoryPageResponse>;
}

export type AuthorityScreen = {
  /** Available only when the daemon can suspend output without losing exit events. */
  setOutputPaused?(paused: boolean): void;
  captureViewport(layered: boolean, cut: () => void, scrollbackRows?: number): Promise<{
    snapshot: TerminalSnapshot;
    screen?: DaemonScreenSnapshot;
  } | undefined>;
  readScreenText(historyLines?: number): ReturnType<TerminalScreenSource["readScreenText"]>;
  getModes(): ReturnType<TerminalScreenSource["getModes"]>;
  onShellEvent(listener: (event: DaemonShellEvent) => void): () => void;
  readHistoryPage(request: Omit<TerminalHistoryPageRequest, "connectionId">): Promise<TerminalHistoryPageResponse>;
};

export type ScreenAttachment = {
  snapshot: TerminalSnapshot;
  screen?: DaemonScreenSnapshot;
  authority?: AuthorityScreen;
};

/** The PTY factory can cross host/session lookup awaits before calling its daemon manager. */
export const screenAttachmentObserver = new AsyncLocalStorage<(attachment: ScreenAttachment) => void>();

export function staleHistoryPage(snapshotId: string): TerminalHistoryPageResponse {
  return { snapshotId, lines: [], startLine: 0, nextCursor: null, done: true, staleSnapshot: true };
}

export function daemonSnapshotChunk(
  connectionId: string,
  snapshot: TerminalSnapshot,
  screen?: DaemonScreenSnapshot,
): TerminalChunk {
  return {
    connectionId, data: snapshotText(snapshot), ...snapshotMetadata(snapshot),
    restoreLayer: screen?.snapshotId ? "viewport" : "full",
    ...(screen?.snapshotId ? { hasOlderHistory: true } : {}),
    ...screen,
  };
}

export class DaemonTerminalScreenSource implements TerminalScreenSource {
  constructor(private readonly connectionId: string, private readonly authority: AuthorityScreen) {}

  async captureViewport(atCut: () => number): Promise<TerminalChunk | undefined> {
    let outputSeq: number | undefined;
    const viewport = await this.authority.captureViewport(
      process.env.MOSHI_DISABLE_LAYERED_RESTORE !== "1",
      () => { outputSeq = atCut(); },
    );
    if (!viewport) return;
    if (outputSeq === undefined) throw new Error("Authority snapshot has no stream cut");
    return { ...daemonSnapshotChunk(this.connectionId, viewport.snapshot, viewport.screen), outputSeq };
  }

  readScreenText(historyLines?: number): ReturnType<TerminalScreenSource["readScreenText"]> {
    return this.authority.readScreenText(historyLines);
  }

  getModes(): ReturnType<TerminalScreenSource["getModes"]> {
    return this.authority.getModes();
  }

  subscribeShellEvents(listener: (event: TerminalShellEvent) => void): () => void {
    return this.authority.onShellEvent((event) => listener({ ...event, connectionId: this.connectionId }));
  }

  readHistoryPage({ connectionId: _connectionId, ...request }: TerminalHistoryPageRequest): Promise<TerminalHistoryPageResponse> {
    return this.authority.readHistoryPage(request);
  }
}
