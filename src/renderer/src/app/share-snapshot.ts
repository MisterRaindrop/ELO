import type { AppSnapshot, HostSnapshot } from "../../../shared/contracts";

type Fields = Record<string, unknown>;

function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function itemId(value: unknown): unknown {
  if (!record(value)) return undefined;
  return value.id ?? (record(value.host) ? value.host.id : undefined);
}

/** IPC snapshots contain plain data. Match moved records by ID and retain incoming order. */
function shareArray(previous: unknown[], incoming: unknown[]): unknown[] {
  let byId: Map<unknown, unknown> | undefined;
  let result: unknown[] | undefined = previous.length === incoming.length ? undefined : [];
  for (let index = 0; index < incoming.length; index++) {
    const value = incoming[index];
    let prior = previous[index];
    const id = itemId(value);
    if (id !== undefined && id !== itemId(prior)) {
      byId ??= new Map(previous.map((entry) => [itemId(entry), entry]));
      prior = byId.get(id);
    }
    const shared = shareValue(prior, value);
    if (!result && !Object.is(shared, previous[index])) result = previous.slice(0, index);
    result?.push(shared);
  }
  return result ?? previous;
}

function shareValue(previous: unknown, incoming: unknown): unknown {
  if (Object.is(previous, incoming)) return previous;
  if (Array.isArray(previous) && Array.isArray(incoming)) return shareArray(previous, incoming);
  if (!record(previous) || !record(incoming)) return incoming;

  const keys = Object.keys(incoming);
  let equal = keys.length === Object.keys(previous).length;
  let merged: Fields | undefined;
  for (const key of keys) {
    const shared = shareValue(previous[key], incoming[key]);
    if (equal && (!Object.is(shared, previous[key]) || !Object.hasOwn(previous, key))) equal = false;
    if (!Object.is(shared, incoming[key])) {
      merged ??= { ...incoming };
      merged[key] = shared;
    }
  }
  return equal ? previous : merged ?? incoming;
}

export function shareSnapshot<T extends AppSnapshot>(previous: T, incoming: T): T {
  return shareValue(previous, incoming) as T;
}

/** The workspace consumes host records, sessions and connection status. The sync clock also advances on idle hosts. */
export function createWorkspaceHostSelector() {
  let previous: HostSnapshot[] = [];
  const views = new WeakMap<HostSnapshot["host"], HostSnapshot>();
  return (hosts: HostSnapshot[]): HostSnapshot[] => {
    const visible = hosts.map(({ lastSyncedAt: _clock, ...fields }) => {
      const cached = views.get(fields.host);
      const keys = Object.keys(fields) as Array<keyof typeof fields>;
      if (cached && keys.length === Object.keys(cached).length
        && keys.every((key) => Object.hasOwn(cached, key) && Object.is(cached[key], fields[key]))) return cached;
      views.set(fields.host, fields);
      return fields;
    });
    if (visible.length !== previous.length || visible.some((host, index) => host !== previous[index])) previous = visible;
    return previous;
  };
}
