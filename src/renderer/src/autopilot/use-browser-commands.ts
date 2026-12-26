import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AutopilotBrowserCommand } from "../../../shared/autopilot-contracts";
import type { AutopilotClient } from "./autopilot-client";

type Reply = Parameters<AutopilotClient["browserCommandReply"]>[0];
type Pending = { command: AutopilotBrowserCommand; expires: number };

// Match AutopilotBrowserHost's request lifetime. A stuck capture must not block later commands.
const COMMAND_LIFETIME_MS = 30_000;

/** The app owns the queue while the workspace is cold. Standalone workspaces can own it locally. */
export function useBrowserCommands(client?: AutopilotClient) {
  const pending = useRef(new Map<string, Pending>());
  const completed = useRef(new Map<string, number>());
  const [head, setHead] = useState<Pending>();

  const reply = useCallback((outcome: Reply) => {
    if (!client || !pending.current.has(outcome.requestId)) return;
    const now = Date.now();
    const settle = (response: Reply) => {
      pending.current.delete(response.requestId);
      completed.current.set(response.requestId, now + COMMAND_LIFETIME_MS);
      void client.browserCommandReply(response).catch(() => undefined);
    };
    settle(outcome);
    // The host starts each deadline at dispatch, including commands still queued.
    for (const [requestId, next] of pending.current) {
      if (next.expires > now) {
        setHead(next);
        return;
      }
      settle({ requestId, error: "Browser command expired" });
    }
    setHead(undefined);
  }, [client]);

  const fail = useCallback((error: Error) => {
    for (const requestId of pending.current.keys()) {
      reply({ requestId, error: error.message || "Autopilot workspace unavailable" });
    }
  }, [reply]);

  useLayoutEffect(() => client?.onAutopilotBrowserCommand((command) => {
    const now = Date.now();
    for (const [id, expires] of completed.current) {
      if (expires > now) break;
      completed.current.delete(id);
    }
    const { requestId } = command;
    if (pending.current.has(requestId) || completed.current.has(requestId)) return;
    const entry = { command, expires: now + COMMAND_LIFETIME_MS };
    pending.current.set(requestId, entry);
    if (pending.current.size === 1) setHead(entry);
  }), [client]);

  useEffect(() => {
    if (!head) return;
    const timer = window.setTimeout(() => {
      reply({ requestId: head.command.requestId, error: "Browser command expired" });
    }, head.expires - Date.now());
    return () => window.clearTimeout(timer);
  }, [head, reply]);

  return useMemo(() => ({ command: head?.command, reply, fail }), [head, reply, fail]);
}
