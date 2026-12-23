import { useEffect, useRef, useState } from "react";
import { connectorChannels, type BotAccessRequest, type ConnectorsOverview } from "../../../shared/bot-connectors";

/** Access decisions append a system chat notice, which main broadcasts through onBotChanged. */
export function useAccessRequests(): { requests: readonly BotAccessRequest[]; refresh(): void } {
  const [requests, setRequests] = useState<readonly BotAccessRequest[]>([]);
  const refresh = useRef(() => undefined as void);
  useEffect(() => {
    const bridge = window.moshi;
    if (!bridge?.invoke) return;
    let active = true;
    let reading = false;
    let revision = 0;
    const load = (): void => {
      revision += 1;
      if (reading) return;
      reading = true;
      void (async () => {
        let current: number;
        do {
          current = revision;
          try {
            const overview = await bridge.invoke<ConnectorsOverview>(connectorChannels.overview);
            if (active && current === revision && Array.isArray(overview?.requests)) {
              setRequests(overview.requests.filter((request) => request.state === "waiting"));
            }
          } catch {
            // Keep the last known pending requests if Core is temporarily unavailable.
          }
        } while (active && current !== revision);
        reading = false;
      })();
    };
    refresh.current = load;
    const off = bridge.onBotChanged?.(load);
    load();
    return () => { active = false; refresh.current = () => undefined; off?.(); };
  }, []);
  return { requests, refresh: () => refresh.current() };
}
