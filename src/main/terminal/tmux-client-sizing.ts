/**
 * Which of Moshi's tmux clients set their window's size. A tmux session open in two places (two
 * Moshi windows, another terminal) is sized by its latest active client, so the other place draws a
 * program laid out for another width: lines cut off, typing piling up at the right edge.
 *
 * A tmux client counts while its terminal is in front in a Moshi window on screen, focused or not:
 * standing aside on every blur let any other client size the window, even one nobody uses (a mosh
 * client left attached for days shrank a session the user still had on screen, the rest drawn as
 * dots). Another terminal typed into still takes the window, as tmux follows the latest input; and
 * when the window is focused again, its terminals in front take the size back. A client whose tab
 * is not in front, or whose window is hidden or minimized, stands aside.
 *
 * A daemon view ("focused") counts only while its window is focused as well: the phone's views of a
 * daemon terminal never claim, so they size it only while no desktop view does.
 */
export interface TmuxClientSizingDependencies {
  /** Resolves false when the client could not be reached (not attached yet, or an old tmux). */
  setClientSize(hostId: string, clientKey: string, claim: boolean): Promise<boolean>;
  forgetClient(hostId: string, clientKey: string): Promise<void>;
  retryDelayMs?: number;
}

/** When a client claims the size: on screen ("visible", tmux), or also focused ("focused", daemon views). */
export type SizingRule = "visible" | "focused";

interface Client {
  hostId: string;
  rule: SizingRule;
  /** The window was focused again: take the size back even where it was never given up. */
  reclaim?: boolean;
  /** What tmux last confirmed. */
  applied?: boolean;
  /** What is being sent now. */
  sending?: boolean;
  attempts: number;
  retry?: ReturnType<typeof setTimeout>;
}

const maxAttempts = 5;

export class TmuxClientSizing {
  private readonly clients = new Map<string, Client>();
  private front = new Set<string>();
  private focused = false;
  private visible = true;

  constructor(private readonly dependencies: TmuxClientSizingDependencies) {}

  /** A connection attached to tmux (or a daemon view); its client key is its connection id. */
  add(connectionId: string, hostId: string, rule: SizingRule = "visible"): void {
    if (this.clients.has(connectionId)) return;
    this.clients.set(connectionId, { hostId, rule, attempts: 0 });
    this.apply(connectionId);
  }

  remove(connectionId: string): void {
    const client = this.clients.get(connectionId);
    if (!client) return;
    if (client.retry) clearTimeout(client.retry);
    this.clients.delete(connectionId);
    void this.dependencies.forgetClient(client.hostId, connectionId).catch(() => undefined);
  }

  /** The connections whose terminals the window shows, whether it has the focus, and whether it is on screen. */
  setFront(connectionIds: readonly string[], focused: boolean, visible = true): void {
    const refocused = focused && !this.focused;
    this.front = new Set(connectionIds);
    this.focused = focused;
    this.visible = visible;
    for (const [connectionId, client] of this.clients) {
      if (refocused && this.wanted(connectionId)) client.reclaim = true;
      this.apply(connectionId);
    }
  }

  /** The terminal just attached is ready: try again now if it could not be reached before. */
  ready(connectionId: string): void {
    const client = this.clients.get(connectionId);
    if (!client || client.applied !== undefined) return;
    client.attempts = 0;
    this.apply(connectionId);
  }

  dispose(): void {
    for (const client of this.clients.values()) if (client.retry) clearTimeout(client.retry);
    this.clients.clear();
  }

  private wanted(connectionId: string): boolean {
    const client = this.clients.get(connectionId);
    if (!client || !this.visible || !this.front.has(connectionId)) return false;
    return client.rule === "visible" || this.focused;
  }

  private apply(connectionId: string): void {
    const client = this.clients.get(connectionId);
    if (!client || client.sending) return;
    const claim = this.wanted(connectionId);
    const reclaim = claim && client.reclaim === true;
    client.reclaim = false;
    if (client.applied === claim && !reclaim) return;
    if (client.retry) {
      clearTimeout(client.retry);
      client.retry = undefined;
    }
    client.sending = true;
    void this.dependencies.setClientSize(client.hostId, connectionId, claim).catch(() => false).then((done) => {
      if (this.clients.get(connectionId) !== client) return;
      client.sending = false;
      if (done) {
        client.applied = claim;
        client.attempts = 0;
      } else if (++client.attempts < maxAttempts) {
        // The client notes its name only once it has attached.
        client.retry = setTimeout(() => {
          client.retry = undefined;
          this.apply(connectionId);
        }, this.dependencies.retryDelayMs ?? 1_500);
        return;
      }
      // What is wanted may have changed while this was on its way, or the window was focused again.
      if (client.applied !== undefined && (client.applied !== this.wanted(connectionId) || client.reclaim)) this.apply(connectionId);
    });
  }
}
