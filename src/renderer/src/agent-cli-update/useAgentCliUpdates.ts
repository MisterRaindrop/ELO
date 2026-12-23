import { useCallback, useEffect, useState } from "react";
import {
  agentCliUpdateChannels,
  agentCliUpdateEventChannels,
  type AgentCliUpdateAgent,
  type AgentCliUpdateCheckInput,
  type AgentCliUpdateDiagnostic,
  type AgentCliUpdateSnapshot,
} from "../../../shared/agent-cli-update";

type Listener = (snapshot: AgentCliUpdateSnapshot) => void;
type Subscribe = (channel: typeof agentCliUpdateEventChannels.changed, listener: Listener) => (() => void) | undefined;
type Invoke = (channel: string, payload?: unknown) => Promise<unknown>;

interface FailureTarget {
  hostId: string;
  agent: AgentCliUpdateAgent;
}

export interface AgentCliUpdateFailure extends FailureTarget {
  hostName: string;
  phase: "failed" | "unknown";
  installId: string;
  diagnostic: AgentCliUpdateDiagnostic;
  command?: string;
}

export interface AgentCliUpdatesController {
  snapshot: AgentCliUpdateSnapshot;
  checkHost(hostId: string, options?: Omit<AgentCliUpdateCheckInput, "hostId">): Promise<void>;
  runUpdate(hostId: string, agent: AgentCliUpdateAgent, expectedInstallId?: string): Promise<void>;
  runAll(hostId?: string): Promise<void>;
  openFailure(hostId: string, agent: AgentCliUpdateAgent): void;
  activeFailure: AgentCliUpdateFailure | null;
  closeFailure(): void;
}

const emptySnapshot: AgentCliUpdateSnapshot = { hosts: [] };
const isSnapshot = (value: unknown): value is AgentCliUpdateSnapshot =>
  Boolean(value && typeof value === "object" && Array.isArray((value as AgentCliUpdateSnapshot).hosts));
const defaultInvoke: Invoke = async (channel, payload) => window.moshi?.invoke?.(channel, payload);
const defaultSubscribe: Subscribe = (_channel, listener) => {
  const bridge = window.moshi as (Window["moshi"] & { onAgentCliUpdateChanged?: (listener: Listener) => () => void }) | undefined;
  return bridge?.onAgentCliUpdateChanged?.(listener);
};

export function useAgentCliUpdates({ invoke = defaultInvoke, subscribe = defaultSubscribe }: {
  invoke?: Invoke;
  subscribe?: Subscribe;
} = {}): AgentCliUpdatesController {
  const [snapshot, setSnapshot] = useState(emptySnapshot);
  const [failureTarget, setFailureTarget] = useState<FailureTarget | null>(null);

  useEffect(() => {
    let disposed = false;
    let receivedChange = false;
    const unsubscribe = subscribe(agentCliUpdateEventChannels.changed, (next) => {
      if (disposed || !isSnapshot(next)) return;
      receivedChange = true;
      setSnapshot(next);
    });
    void invoke(agentCliUpdateChannels.getState).then((initial) => {
      if (!disposed && !receivedChange && isSnapshot(initial)) setSnapshot(initial);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [invoke, subscribe]);

  const checkHost = useCallback(async (hostId: string, options?: Omit<AgentCliUpdateCheckInput, "hostId">) => {
    await invoke(agentCliUpdateChannels.check, { ...options, hostId }).catch(() => undefined);
  }, [invoke]);
  const runUpdate = useCallback(async (hostId: string, agentId: AgentCliUpdateAgent, expectedInstallId?: string) => {
    await invoke(agentCliUpdateChannels.run, { hostId, agentId, ...(expectedInstallId ? { expectedInstallId } : {}) }).catch(() => undefined);
  }, [invoke]);
  const runAll = useCallback(async (hostId?: string) => {
    await invoke(agentCliUpdateChannels.runAll, hostId ? { hostId } : {}).catch(() => undefined);
  }, [invoke]);
  const openFailure = useCallback((hostId: string, agent: AgentCliUpdateAgent) => setFailureTarget({ hostId, agent }), []);
  const closeFailure = useCallback(() => setFailureTarget(null), []);

  let activeFailure: AgentCliUpdateFailure | null = null;
  if (failureTarget) {
    const host = snapshot.hosts.find(({ hostId }) => hostId === failureTarget.hostId);
    const run = host?.runs[failureTarget.agent];
    if (host && (run?.phase === "failed" || run?.phase === "unknown")) {
      const item = host.updates.find(({ agent, installId }) => agent === failureTarget.agent && installId === run.installId);
      activeFailure = {
        ...failureTarget,
        hostName: host.hostName,
        phase: run.phase,
        installId: run.installId,
        diagnostic: run.diagnostic,
        command: run.diagnostic.command ?? item?.command,
      };
    }
  }

  return { snapshot, checkHost, runUpdate, runAll, openFailure, activeFailure, closeFailure };
}
