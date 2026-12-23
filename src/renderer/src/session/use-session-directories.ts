import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HostSnapshot, SessionDirectories, SessionRecord } from "../../../shared/contracts";
import { hostConnectionKey } from "../../../shared/session-keeper";

/** A host is asked where its sessions are at most this often. */
const sessionDirectoriesIntervalMs = 30_000;

interface HostAsk {
  /** When the host was last asked. */
  at: number;
  /** Counts the asks: only the answer to the latest one is taken. */
  count: number;
  /** The next ask, waiting for the interval since the last one to pass. */
  timer?: ReturnType<typeof setTimeout>;
}

interface LiveHost {
  snapshot: HostSnapshot;
  sessionIds: ReadonlySet<string>;
}

type DirectoryAnswers = Readonly<Record<string, Readonly<SessionDirectories>>>;

/** A session the main process can place (tmux, the daemon) and whose record does not say where it is. */
function unplaced(session: SessionRecord): boolean {
  return (session.provider === "tmux" || session.provider === "moshi") && !session.cwd?.trim();
}

function due(snapshot: HostSnapshot | undefined): boolean {
  return snapshot?.runtimeState === "online" && snapshot.sessions.some(unplaced);
}

/** The answer when it is session ids to absolute paths; anything else is not taken. */
function directoriesOf(answer: unknown): Readonly<SessionDirectories> | undefined {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined;
  const directories: SessionDirectories = {};
  for (const [sessionId, path] of Object.entries(answer)) {
    if (typeof path === "string" && path.startsWith("/")) directories[sessionId] = path;
  }
  return directories;
}

function same(left: Readonly<SessionDirectories> | undefined, right: Readonly<SessionDirectories>): boolean {
  if (!left) return false;
  const keys = Object.keys(right);
  return keys.length === Object.keys(left).length && keys.every((key) => left[key] === right[key]);
}

function retainDirectories(directories: Readonly<SessionDirectories>, ids: ReadonlySet<string>): Readonly<SessionDirectories> {
  let next: SessionDirectories | undefined;
  for (const id of Object.keys(directories)) {
    if (ids.has(id)) continue;
    next ??= { ...directories };
    delete next[id];
  }
  return next ?? directories;
}

function retainAnswers(answers: DirectoryAnswers, live: ReadonlyMap<string, LiveHost>): DirectoryAnswers {
  let next: Record<string, Readonly<SessionDirectories>> | undefined;
  for (const [key, answer] of Object.entries(answers)) {
    const host = live.get(key);
    const retained = host && retainDirectories(answer, host.sessionIds);
    if (retained === answer) continue;
    next ??= { ...answers };
    if (retained) next[key] = retained;
    else delete next[key];
  }
  return next ?? answers;
}

/**
 * Where the tmux and daemon sessions of the online hosts are (session:directories, by session id),
 * for the sidebar's projects. A host is asked when the sidebar mounts and when its sessions change
 * (every host sync brings them anew), at most once every 30 seconds: a change sooner is asked about
 * when that time is up. Only hosts with such a session whose record has no directory are asked. A
 * host's last answer stays while it is offline for sessions still in its snapshot. It goes when
 * the host is removed or made to reach another machine.
 */
export function useSessionDirectories(
  hosts: readonly HostSnapshot[],
  read: (hostId: string) => Promise<unknown>,
): Readonly<SessionDirectories> {
  // By SSH destination.
  const [answers, setAnswers] = useState<DirectoryAnswers>({});
  const asks = useRef(new Map<string, HostAsk>());
  const live = useMemo(() => new Map(hosts.map((snapshot) => [hostConnectionKey(snapshot.host), {
    snapshot, sessionIds: new Set(snapshot.sessions.map((session) => session.id)),
  }])), [hosts]);
  const latest = useRef({ live, read });
  useLayoutEffect(() => { latest.current = { live, read }; }, [live, read]);
  const retained = useMemo(() => retainAnswers(answers, live), [answers, live]);

  useEffect(() => {
    if (retained !== answers) setAnswers((current) => retainAnswers(current, live));
  }, [answers, live, retained]);

  useEffect(() => {
    for (const [key, entry] of asks.current) {
      if (live.has(key)) continue;
      clearTimeout(entry.timer);
      asks.current.delete(key);
    }

    const ask = (key: string, hostId: string, entry: HostAsk): void => {
      entry.at = Date.now();
      const count = ++entry.count;
      void latest.current.read(hostId).then((answer) => {
        // The host was removed or edited, or asked again since: this answer is not the latest.
        const host = latest.current.live.get(key);
        if (!host || asks.current.get(key) !== entry || entry.count !== count) return;
        const directories = directoriesOf(answer);
        if (!directories) return;
        const offline = host.snapshot.runtimeState === "offline" || host.snapshot.runtimeState === "disconnected";
        setAnswers((current) => {
          const next = retainDirectories(offline ? { ...current[key], ...directories } : directories, host.sessionIds);
          return same(current[key], next) ? current : { ...current, [key]: next };
        });
      }, () => undefined);
    };
    for (const [key, { snapshot }] of live) {
      const hostId = snapshot.host.id;
      if (!due(snapshot)) continue;
      let entry = asks.current.get(key);
      if (!entry) {
        entry = { at: Number.NEGATIVE_INFINITY, count: 0 };
        asks.current.set(key, entry);
      }
      if (entry.timer) continue;
      const wait = entry.at + sessionDirectoriesIntervalMs - Date.now();
      if (wait <= 0) {
        ask(key, hostId, entry);
        continue;
      }
      const waiting = entry;
      waiting.timer = setTimeout(() => {
        waiting.timer = undefined;
        if (asks.current.get(key) !== waiting) return;
        if (due(latest.current.live.get(key)?.snapshot)) ask(key, hostId, waiting);
      }, wait);
    }
  }, [live]);

  useEffect(() => () => {
    for (const entry of asks.current.values()) clearTimeout(entry.timer);
    asks.current.clear();
  }, []);

  return useMemo(() => Object.assign({}, ...Object.values(retained)) as Readonly<SessionDirectories>, [retained]);
}
