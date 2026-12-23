import type { HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { RemoteCommandRunner } from "../remote";
import { readPaneStates } from "./pane-state";

/**
 * Latest tmux pane hook state per host, refreshed by host sync and by the Bot supervisor. The tmux
 * session backend owns it; SessionBackends.decorate overlays it onto the snapshot.
 */
export class HookStateService {
  private readonly panesByHost = new Map<string, { panes: PaneHookState[]; at: number }>();

  constructor(
    private readonly runner: RemoteCommandRunner,
    private readonly now: () => number = Date.now,
  ) {}

  async refresh(host: HostRecord, signal?: AbortSignal): Promise<PaneHookState[]> {
    const panes = await readPaneStates(this.runner, host, signal);
    signal?.throwIfAborted();
    this.panesByHost.set(host.id, { panes, at: this.now() });
    return panes;
  }

  panes(hostId: string): PaneHookState[] | undefined {
    return this.panesByHost.get(hostId)?.panes;
  }

  forget(hostId: string): void {
    this.panesByHost.delete(hostId);
  }
}
