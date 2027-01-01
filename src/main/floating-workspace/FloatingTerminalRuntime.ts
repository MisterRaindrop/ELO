// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { DaemonManager } from "../daemon/daemon-manager";
import { TerminalManager } from "../terminal/TerminalManager";
import { openDaemonPty } from "../terminal/daemon-pty";
import type { TerminalOpenResult, PtyLike } from "../terminal/types";
import { startInWorktree } from "../worktrees/worktree-guard";
import type { FloatingWorkspaceStore } from "./FloatingWorkspaceStore";

/** The local daemon owns processes/history. This manager owns only detachable renderer views. */
export class FloatingTerminalRuntime {
  readonly manager: TerminalManager;
  private readonly opened = new Map<string, Promise<TerminalOpenResult>>();
  private readonly connections = new Map<string, string>();
  private generation = 0;
  constructor(
    private readonly store: FloatingWorkspaceStore,
    private readonly daemon: DaemonManager,
    openPty: (daemon: DaemonManager, id: string, cols: number, rows: number) => Promise<PtyLike> = openDaemonPty,
    localTerminalProxyEnv?: () => Record<string, string>,
  ) {
    this.manager = new TerminalManager({
      resolveTarget: async ({ sessionId }) => {
        const snapshot = await store.get();
        const tab = snapshot.workspace.tabs.find((t) => t.id === sessionId && t.kind === "terminal");
        if (!snapshot.settings.enabled || !tab) throw new Error("Floating terminal is unavailable");
        return {
          host: { id: "moshi-floating-local", address: "localhost", username: "local", sshPort: 22, authKind: "ssh-agent", preferredTransport: "ssh" },
          session: { id: sessionId, provider: "moshi", remoteSessionId: `moshi-floating-${sessionId}` },
        };
      },
      openDaemon: async (target, cols, rows) => {
        const tab = (await store.get()).workspace.tabs.find((t) => t.id === target.session.id)!;
        const name = `moshi-floating-${tab.id}`;
        const existing = (await daemon.listTerminals()).find((t) => t.name === name);
        const proxyEnv = localTerminalProxyEnv?.() ?? {};
        const cwd = existing ? undefined : await store.resolveTerminalDirectory();
        const terminal = existing ?? await startInWorktree(undefined, cwd, () => daemon.createTerminal({
          name,
          cols,
          rows,
          cwd,
          ...(Object.keys(proxyEnv).length > 0 ? { env: proxyEnv } : {}),
          ...(tab.agent ? { command: tab.agent } : {}),
        }));
        return openPty(daemon, terminal.id, cols, rows);
      },
    });
    this.manager.onExit(({ connectionId }) => { const id = this.connections.get(connectionId); this.connections.delete(connectionId); if (id) this.opened.delete(id); });
  }
  async open(id: string, columns: number, rows: number): Promise<TerminalOpenResult & { cwd?: string }> {
    const viewGeneration = this.generation;
    const tab = (await this.store.get()).workspace.tabs.find((t) => t.id === id && t.kind === "terminal");
    if (!tab) throw new Error("Unknown floating terminal");
    let opening = this.opened.get(id);
    if (!opening) {
      const generation = this.generation;
      opening = this.manager.open({ hostId: "moshi-floating-local", sessionId: id, columns, rows }).then((result) => {
        if (generation !== this.generation) { this.manager.close(result.connectionId); throw new Error("Floating view was detached"); }
        this.connections.set(result.connectionId, id); return result;
      });
      this.opened.set(id, opening);
      void opening.catch(() => { if (this.opened.get(id) === opening) this.opened.delete(id); });
    }
    const result = await opening;
    const terminal = (await this.daemon.listTerminals().catch(() => [])).find((item) => item.name === `moshi-floating-${id}`);
    const cwd = terminal?.oscCwd ?? await this.store.resolveTerminalDirectory().catch(() => undefined);
    if (viewGeneration !== this.generation || !this.owns(result.connectionId)) throw new Error("Floating view was detached");
    return { ...result, ...(cwd ? { cwd } : {}) };
  }
  owns(connectionId: string): boolean { return this.connections.has(connectionId); }
  detachConnection(connectionId: string): void { const id = this.connections.get(connectionId); this.manager.close(connectionId); this.connections.delete(connectionId); if (id) this.opened.delete(id); }
  detach(): void { this.generation++; this.manager.closeAll(); this.opened.clear(); this.connections.clear(); }
  async closeTab(id: string): Promise<void> {
    const pending = this.opened.get(id);
    if (pending) { const result = await pending.catch(() => null); if (result) this.detachConnection(result.connectionId); }
    const terminal = (await this.daemon.listTerminals()).find((t) => t.name === `moshi-floating-${id}`);
    if (terminal) await this.daemon.request("kill", { id: terminal.id });
  }
}
