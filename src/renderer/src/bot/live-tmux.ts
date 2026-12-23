import { useEffect, useRef, useState } from "react";
import { ipcChannels, type AppSnapshot, type HostSnapshot, type Language, type TmuxSessionInfo } from "../../../shared/contracts";
import type { TakeoverTarget } from "../../../shared/execution-contracts";
import { activeLanguage } from "../locale";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

/** What each host reported when asked for its tmux sessions. */
export type LiveTmux = Readonly<Record<string, TmuxSessionInfo[] | { error: string } | "loading">>;

/**
 * Lists the tmux sessions running on every host while `enabled`, so the user
 * can pick one that was never added to Moshi as a connection.
 */
export function useLiveTmux(hosts: readonly HostSnapshot[], enabled: boolean, invoke: Invoke | undefined): LiveTmux {
  const [live, setLive] = useState<LiveTmux>({});
  // Callers may pass a new function every render; asking again must not depend on it.
  const invokeRef = useRef(invoke);
  invokeRef.current = invoke;
  const hostIds = hosts.map(({ host }) => host.id).join("\n");
  useEffect(() => {
    const ask = invokeRef.current;
    if (!enabled || !ask) return;
    let cancelled = false;
    const ids = hostIds ? hostIds.split("\n") : [];
    // Hosts asked now show "loading" until their fresh list arrives, so an ended session is never offered.
    // Hosts not asked (hidden by the host filter) keep their last list, so picks there survive the switch.
    setLive((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, "loading" as const])) }));
    for (const hostId of ids) {
      ask<TmuxSessionInfo[]>(ipcChannels.tmuxList, { hostId })
        .then((sessions) => Array.isArray(sessions) ? sessions : [])
        .catch((caught: unknown) => ({ error: errorText(caught) }))
        .then((result) => {
          if (!cancelled) setLive((current) => ({ ...current, [hostId]: result }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [enabled, hostIds]);
  return live;
}

/** Picked options: sessions not yet in Moshi are added as tmux connections first. */
export async function resolveTargets(
  picked: ReadonlyArray<TakeoverTarget & { add?: { hostId: string; name: string; kind?: "tmux" | "moshi" } }>,
  invoke: Invoke,
  language?: Language,
): Promise<TakeoverTarget[]> {
  const en = activeLanguage(language) === "en";
  const targets: TakeoverTarget[] = [];
  for (const option of picked) {
    if (!option.add) {
      targets.push({
        hostId: option.hostId,
        sessionId: option.sessionId,
        ...(option.transport ? { transport: option.transport } : {}),
        ...(option.provider ? { provider: option.provider } : {}),
        ...(option.cwd ? { cwd: option.cwd } : {}),
        ...(option.label ? { label: option.label } : {}),
      });
      continue;
    }
    const { hostId, name } = option.add;
    const kind = option.add.kind ?? "tmux";
    const snapshot = await invoke<AppSnapshot>(ipcChannels.sessionCreate, { hostId, kind, name, tmuxTarget: name });
    const session = snapshot?.hosts?.find((entry) => entry.host.id === hostId)?.sessions
      .find((candidate) => candidate.provider === kind && (candidate.tmuxPane === name || candidate.remoteSessionId === name));
    if (!session) throw new Error(en
      ? `Failed to add ${kind === "moshi" ? "background process" : "tmux"} session "${name}"`
      : `添加${kind === "moshi" ? "后台进程" : " tmux "}会话“${name}”失败`);
    targets.push({ hostId, sessionId: session.id });
  }
  return targets;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}
