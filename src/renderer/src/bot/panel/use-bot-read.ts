// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// One read of a Bot's panel data from Core, kept while the panel shows and read again when Bot data
// changes (at most once a second, since work changes come in bursts). The last read stays on screen
// while the next one is on its way, and after a read fails.
import { useCallback, useEffect, useRef, useState } from "react";
import type { BotClient } from "../bot-client";

export type BotReadState = "loading" | "ready" | "failed";

/** Work changes come in bursts, so reads start at most this often. */
export const MIN_READ_GAP_MS = 1_000;

export type BotPanelClient = Pick<BotClient, "invoke" | "onChanged">;

export function useBotRead<T>(client: BotPanelClient, channel: string, payload: Record<string, unknown> | null): {
  data: T | undefined;
  state: BotReadState;
  retry(): void;
} {
  const [data, setData] = useState<{ key: string; value: T }>();
  const [state, setState] = useState<BotReadState>("loading");
  const [attempt, setAttempt] = useState(0);
  const key = payload ? `${channel}\u0000${JSON.stringify(payload)}` : "";
  const keyRef = useRef(key);
  keyRef.current = key;
  useEffect(() => {
    if (!payload) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastRead = 0;
    let reading = false;
    let again = false;
    const read = (): void => {
      if (cancelled) return;
      if (reading) { again = true; return; }
      reading = true;
      lastRead = Date.now();
      void client.invoke<T>(channel, payload).then((value) => {
        if (cancelled) return;
        setData({ key, value });
        setState("ready");
      }, () => {
        if (!cancelled) setState("failed");
      }).finally(() => {
        reading = false;
        if (again && !cancelled) { again = false; schedule(); }
      });
    };
    const schedule = (): void => {
      if (cancelled || timer) return;
      const wait = Math.max(0, lastRead + MIN_READ_GAP_MS - Date.now());
      timer = setTimeout(() => { timer = undefined; read(); }, wait);
    };
    setState((current) => (current === "ready" ? current : "loading"));
    read();
    const off = client.onChanged(() => schedule());
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      off();
    };
    // payload is read through key, so a new object with the same content changes nothing.
  }, [client, key, attempt]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { data: data && data.key === keyRef.current ? data.value : undefined, state: data && data.key !== key && state === "ready" ? "loading" : state, retry };
}
