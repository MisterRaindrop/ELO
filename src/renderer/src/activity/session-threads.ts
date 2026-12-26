import { buildSessionDisplayNameMap } from "../../../shared/activity-session";
import type { HostSnapshot, SessionRecord } from "../../../shared/contracts";
import { withTerminalActivity } from "../../../shared/session-turn-state";
import { buildActivityThreads, type ActivitySources, type ActivityTerminalObservations, type ActivityThread } from "./activity-threads";

interface Inputs extends Pick<ActivitySources, "marks" | "notes" | "completions" | "unreadCompleted"> {
  runtimes: ActivityTerminalObservations["runtimes"];
  reported?: ActivityTerminalObservations["runtimes"];
}

function changedIds(before: Inputs, after: Inputs) {
  const changed = new Set<string>();
  const compare = (a: Readonly<Record<string, unknown>> = {}, b: Readonly<Record<string, unknown>> = {}, marks = false) => {
    if (a === b) return;
    for (const key of Object.keys(a)) {
      if (a[key] !== b[key] && (!marks || key.startsWith("session:"))) changed.add(marks ? key.slice(8) : key);
    }
    for (const key of Object.keys(b)) {
      if (!Object.hasOwn(a, key) && (!marks || key.startsWith("session:"))) changed.add(marks ? key.slice(8) : key);
    }
  };
  for (const key of ["runtimes", "reported", "notes", "completions"] as const) compare(before[key], after[key]);
  for (const key of ["reads", "readAt", "unread", "settled", "cleared"] as const) compare(before.marks[key], after.marks[key], true);
  if (before.unreadCompleted !== after.unreadCompleted) {
    for (const id of before.unreadCompleted) if (!after.unreadCompleted.has(id)) changed.add(id);
    for (const id of after.unreadCompleted) if (!before.unreadCompleted.has(id)) changed.add(id);
  }
  return changed;
}

/** The shared inbox builder owns all event, shelf and status rules. Only duplicate
 * names and the stable order for timestamp ties need the whole host catalog. */
export function createSessionThreadSelector(catalog: Pick<ActivitySources, "hosts" | "language" | "localUser" | "found" | "now">) {
  const index = new Map<string, { host: HostSnapshot; session: SessionRecord; title: string; order: number }>();
  for (const host of catalog.hosts) {
    const names = buildSessionDisplayNameMap(host.sessions);
    for (const session of host.sessions) {
      index.set(session.id, { host, session, title: names.get(session.id)!, order: index.size });
    }
  }
  let previous: Inputs | undefined;
  let threads: ActivityThread[] = [];
  return (inputs: Inputs) => {
    const dirty = previous ? changedIds(previous, inputs) : new Set(index.keys());
    previous = inputs;
    if (!dirty.size) return threads;
    const byHost = new Map<HostSnapshot, HostSnapshot>();
    for (const id of dirty) {
      const entry = index.get(id);
      if (!entry) continue;
      const { host, session } = entry;
      const subset = byHost.get(host) ?? { ...host, sessions: [] };
      byHost.set(host, subset);
      const local = withTerminalActivity(session, inputs.runtimes[id]);
      subset.sessions.push(inputs.reported ? withTerminalActivity(local, inputs.reported[id]) : local);
    }
    const updated = buildActivityThreads({ ...catalog, ...inputs, hosts: [...byHost.values()], botRows: [] });
    for (const row of updated) row.title = index.get(row.session!.id)!.title;
    const order = (row: ActivityThread) => index.get(row.session!.id)!.order;
    threads = threads.filter(row => !dirty.has(row.session!.id)).concat(updated)
      .sort((a, b) => b.at - a.at || order(a) - order(b));
    return threads;
  };
}
