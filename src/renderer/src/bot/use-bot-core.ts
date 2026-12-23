import { useCallback, useEffect, useRef, useState } from "react";
import type { BotClient } from "./bot-client";

/**
 * Reads one Bot channel for `botId` and keeps it current: Core's change events carry no Bot id, so
 * every change reads again, never two reads at once; a change during a read gets one follow-up.
 * The value belongs to the Bot it was read for, so switching Bots never shows the last one's.
 */
export function useBotRead<T>(client: BotClient, channel: string, botId: string, extra?: Record<string, unknown>): {
  value: T | undefined;
  error: string;
  reload(): void;
  setError(message: string): void;
} {
  const [loaded, setLoaded] = useState<{ key: string; value: T }>();
  const [errorState, setErrorState] = useState<{ key: string; message: string }>();
  const key = `${botId}\u0000${JSON.stringify(extra ?? {})}`;
  const refresh = useRef<() => void>(() => undefined);
  const extraRef = useRef(extra);
  extraRef.current = extra;
  useEffect(() => {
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
            const next = await client.invoke<T>(channel, { botId, ...extraRef.current });
            if (active && !changed) { setLoaded({ key, value: next }); setErrorState(undefined); }
          } catch (reason) {
            if (active && !changed) setErrorState({ key, message: errorMessage(reason) });
          }
        } while (active && changed);
        reading = false;
      })();
    };
    refresh.current = load;
    load();
    const off = client.onChanged(load);
    return () => { active = false; off(); if (refresh.current === load) refresh.current = () => undefined; };
  }, [client, channel, botId, key]);
  const reload = useCallback(() => refresh.current(), []);
  const setError = useCallback((message: string) => setErrorState({ key, message }), [key]);
  return { value: loaded?.key === key ? loaded.value : undefined, error: errorState?.key === key ? errorState.message : "", reload, setError };
}

/** An IPC error as the user reads it, without Electron's wrapper. */
export function errorMessage(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}
