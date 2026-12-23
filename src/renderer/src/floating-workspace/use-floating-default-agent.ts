// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useState } from "react";
import { agentCatalogChannels, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import { invokeFloating } from "./client";
/** Read the existing redacted desktop settings; keep only an agent supported by the scratch runtime. */
export function useFloatingDefaultAgent(open: boolean): "claude" | "codex" | null {
  const [agent, setAgent] = useState<"claude" | "codex" | null>(null);
  useEffect(() => {
    if (!open) return;
    let current = true;
    const refresh = (): void => {
      void invokeFloating<AgentLaunchDefaults>(agentCatalogChannels.defaultsGet).then((settings) => {
        if (!current) return;
        const id = settings?.defaultAgent;
        setAgent((id === "claude" || id === "codex") && settings.agents?.[id]?.enabled !== false ? id : null);
      }).catch(() => { if (current) setAgent(null); });
    };
    refresh(); window.addEventListener("focus", refresh);
    return () => { current = false; window.removeEventListener("focus", refresh); };
  }, [open]);
  return agent;
}
