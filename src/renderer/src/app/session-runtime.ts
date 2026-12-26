import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import type { HostSnapshot, SessionRecord, SessionRuntimeState } from "../../../shared/contracts";
import { canInferTerminalActivity, hasUnknownTurnState, withTerminalActivity } from "../../../shared/session-turn-state";
import { createDisplayHostSelector } from "./session-catalog";

interface SessionActivity {
  state?: SessionRuntimeState;
  unread: boolean;
}

interface ActivitySnapshot {
  states: Record<string, SessionRuntimeState>;
  unread: ReadonlySet<string>;
}

const idle: SessionActivity = { unread: false };
const empty: ActivitySnapshot = { states: {}, unread: new Set() };
const noSubscription = () => () => {};
const emptySnapshot = () => empty;

/** One per workspace. Terminal output never invalidates the session catalog or layout. */
export class SessionRuntimeStore {
  private readonly records = new Map<string, SessionActivity>();
  private readonly rows = new Map<string, Set<() => void>>();
  private readonly aggregates = new Set<(id: string) => void>();
  private snapshot?: ActivitySnapshot;
  private states?: ActivitySnapshot["states"];
  private unread?: ActivitySnapshot["unread"];
  private pending?: Set<string>;
  private revision = 0;

  get version() { return this.revision; }

  project = (session: SessionRecord) => withTerminalActivity(session, this.get(session.id).state);

  batch(update: () => void) {
    if (this.pending) return update();
    const ids = new Set<string>();
    this.pending = ids;
    try {
      update();
    } finally {
      this.pending = undefined;
      for (const id of ids) this.notify(id);
    }
  }

  get = (id: string) => this.records.get(id) ?? idle;

  subscribeRow(id: string, listener: () => void) {
    const listeners = this.rows.get(id) ?? new Set();
    this.rows.set(id, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.rows.delete(id);
    };
  }

  subscribe = (listener: (id: string) => void) => {
    this.aggregates.add(listener);
    return () => { this.aggregates.delete(listener); };
  };

  // Only aggregate consumers (inbox observations, activity-based sorting and the open
  // board) need the whole overlay. Never scan the catalog to construct it.
  getSnapshot = (): ActivitySnapshot => {
    if (!this.snapshot) {
      if (!this.states) {
        const states: ActivitySnapshot["states"] = Object.create(null);
        for (const [id, record] of this.records) if (record.state) states[id] = record.state;
        this.states = states;
      }
      if (!this.unread) {
        const unread = new Set<string>();
        for (const [id, record] of this.records) if (record.unread) unread.add(id);
        this.unread = unread;
      }
      this.snapshot = { states: this.states, unread: this.unread };
    }
    return this.snapshot;
  };

  private commit(id: string, state: SessionRuntimeState | undefined, unread: boolean) {
    const previous = this.get(id);
    if (previous.state === state && previous.unread === unread) return;
    if (state || unread) this.records.set(id, { state, unread });
    else this.records.delete(id);
    this.revision++;
    this.snapshot = undefined;
    if (previous.state !== state) this.states = undefined;
    if (previous.unread !== unread) this.unread = undefined;
    if (this.pending) this.pending.add(id);
    else this.notify(id);
  }

  private notify(id: string) {
    this.rows.get(id)?.forEach((notify) => notify());
    this.aggregates.forEach((notify) => notify(id));
  }

  setState = (id: string, state: SessionRuntimeState) => {
    this.commit(id, state, state !== "working" && state !== "connecting" && this.get(id).unread);
  };

  setUnread(id: string, unread: boolean) {
    this.commit(id, this.get(id).state, unread);
  }

  remove(id: string) {
    this.commit(id, undefined, false);
  }

  /** Reconcile on catalog changes only. A program or agent hook supersedes the heuristic. */
  reconcile(catalog: ReadonlyMap<string, SessionRecord>, clearTracker: (id: string) => void) {
    this.batch(() => {
      for (const [id, { state, unread }] of this.records) {
        const session = catalog.get(id);
        if (!session || (state === "unknown" && canInferTerminalActivity(session))) {
          clearTracker(id);
          this.remove(id);
        } else if (!canInferTerminalActivity(session)) {
          if (state && state !== "unknown") clearTracker(id);
          const seen = hasUnknownTurnState(session) || ["unknown", "working", "waiting"].includes(session.runtimeState);
          this.commit(id, undefined, unread && !seen);
        }
      }
    });
  }
}

export const SessionRuntimeContext = createContext<SessionRuntimeStore | null>(null);

export function useSessionActivity(id: string) {
  const store = useContext(SessionRuntimeContext);
  const subscribe = useCallback((notify: () => void) => store?.subscribeRow(id, notify) ?? (() => {}), [store, id]);
  const get = () => store?.get(id) ?? idle;
  return useSyncExternalStore(subscribe, get, get);
}

export function useRuntimeSession(session: SessionRecord): SessionRecord {
  const { state } = useSessionActivity(session.id);
  return useMemo(() => withTerminalActivity(session, state), [session, state]);
}

export function useRuntimeSnapshot(active = true) {
  const store = useContext(SessionRuntimeContext);
  const source = active ? store : null;
  const get = source?.getSnapshot ?? emptySnapshot;
  const { states, unread } = useSyncExternalStore(source?.subscribe ?? noSubscription, get, get);
  return { states, unread, connected: Boolean(source) };
}

export function useRuntimeHosts(hosts: HostSnapshot[], active = true) {
  const { states, unread, connected } = useRuntimeSnapshot(active);
  const select = useMemo(createDisplayHostSelector, []);
  const displayHosts = useMemo(() => connected ? select(hosts, states) : hosts, [connected, hosts, states, select]);
  return { hosts: displayHosts, states, unread, connected };
}
