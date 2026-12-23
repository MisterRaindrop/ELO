// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Reads for the items panel: a list of Bots' items, one item with its activity, and a linked PR's
// live state. Each read follows Core's change events without overlapping requests.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  botItemChannels,
  type BotItemPullRequestRead,
  type BotItemShowRead,
  type BotItemsListRead,
} from "../../../../shared/bot-items";
import type { BotClient } from "../bot-client";

export type ItemsClient = Pick<BotClient, "invoke" | "onChanged">;

export function errorText(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

/** A read kept current: once on mount, again on each change, never two at once (a change during one gets one more). */
function useFollowedRead<T>(client: ItemsClient, key: string, read: (() => Promise<T>) | null): { value?: T; error?: string; retry(): void } {
  const [state, setState] = useState<{ key: string; value?: T; error?: string }>({ key });
  const reload = useRef<() => void>(() => undefined);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!readRef.current) return undefined;
    let active = true;
    let reading = false;
    let changed = false;
    const load = (): void => {
      if (reading) { changed = true; return; }
      reading = true;
      void (async () => {
        do {
          changed = false;
          try {
            const next = await readRef.current!();
            if (active && !changed) setState({ key, value: next });
          } catch (reason) {
            if (active && !changed) setState((current) => ({ key, ...(current.key === key ? { value: current.value } : {}), error: errorText(reason) }));
          }
        } while (active && changed);
        reading = false;
      })();
    };
    reload.current = load;
    load();
    const off = client.onChanged(load);
    return () => { active = false; off(); };
  }, [client, key, read === null]);
  const current = state.key === key ? state : { key };
  return { ...(current.value !== undefined ? { value: current.value } : {}), ...(current.error ? { error: current.error } : {}), retry: () => reload.current() };
}

/** These Bots' items, open ones and the latest closed. */
export function useBotItemsList(client: ItemsClient, botIds: readonly string[]): { read?: BotItemsListRead; error?: string; retry(): void } {
  const key = botIds.join("\n");
  const read = useCallback(() => client.invoke<BotItemsListRead>(botItemChannels.list, { botIds: key ? key.split("\n") : [] }), [client, key]);
  const { value, error, retry } = useFollowedRead(client, key, read);
  return { ...(value ? { read: value } : {}), ...(error ? { error } : {}), retry };
}

/** One item with a page of its activity; `loadEarlier` adds the page before it. */
export function useBotItem(client: ItemsClient, uid: string): { read?: BotItemShowRead; error?: string; retry(): void; loadEarlier?(): void } {
  const read = useCallback(() => client.invoke<BotItemShowRead>(botItemChannels.show, { uid }), [client, uid]);
  const { value, error, retry } = useFollowedRead(client, uid, read);
  // Earlier pages the user asked for stay in front of the newest page as it refreshes.
  const [earlier, setEarlier] = useState<{ uid: string; events: BotItemShowRead["events"]; cursor?: string }>();
  const older = earlier?.uid === uid ? earlier : undefined;
  const merged = useMemo((): BotItemShowRead | undefined => {
    if (!value) return undefined;
    if (!older) return value;
    const first = value.events[0]?.id;
    const before = older.events.filter((event) => Number(event.id.slice(1)) < Number(first?.slice(1) ?? Infinity));
    return { ...value, events: [...before, ...value.events], ...(older.cursor ? { earlierCursor: older.cursor } : { earlierCursor: undefined }) };
  }, [value, older]);
  const cursor = merged?.earlierCursor;
  const loadEarlier = cursor ? () => {
    void client.invoke<BotItemShowRead>(botItemChannels.show, { uid, before: cursor }).then((page) => {
      setEarlier((current) => ({ uid, events: [...page.events, ...(current?.uid === uid ? current.events : [])], ...(page.earlierCursor ? { cursor: page.earlierCursor } : {}) }));
    }, () => undefined);
  } : undefined;
  return { ...(merged ? { read: merged } : {}), ...(error ? { error } : {}), retry, ...(loadEarlier ? { loadEarlier } : {}) };
}

/** The clock rows age by: once a minute. */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const PR_FRESH_MS = 60_000;
const prReads = new Map<string, { at: number; read: Promise<BotItemPullRequestRead> }>();

/** A linked PR's live state through the host's gh, shared by every chip showing it for a minute. */
export function useLivePullRequest(client: ItemsClient, url: string): BotItemPullRequestRead | undefined {
  const [read, setRead] = useState<{ url: string; value: BotItemPullRequestRead }>();
  useEffect(() => {
    let active = true;
    const cached = prReads.get(url);
    const entry = cached && Date.now() - cached.at < PR_FRESH_MS
      ? cached
      : { at: Date.now(), read: client.invoke<BotItemPullRequestRead>(botItemChannels.pullRequest, { url }).catch((reason: unknown): BotItemPullRequestRead => ({ ok: false, reason: "unavailable", message: errorText(reason) })) };
    prReads.set(url, entry);
    void entry.read.then((value) => { if (active) setRead({ url, value }); });
    return () => { active = false; };
  }, [client, url]);
  return read?.url === url ? read.value : undefined;
}

/** For tests: forget PR reads between cases. */
export function forgetPullRequestReads(): void {
  prReads.clear();
}
