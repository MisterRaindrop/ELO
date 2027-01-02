import { isTerminalAgentId, terminalAgents, type TerminalAgentId } from "../../shared/agent-catalog";
import { isAgentModelId, type AgentLaunchDefault } from "../../shared/agent-launch-defaults";
import { catalogText } from "../../shared/model-catalog-cache";
import type { NewSessionEffort, NewSessionPermission } from "../../shared/contracts";
import { resolveWorktreeLaunchMode } from "../../shared/worktrees";
import type { AgentLaunchDefaultsStore } from "../agent-catalog/AgentLaunchDefaultsStore";
import type { WorktreeSettingsStore } from "../worktrees/worktree-settings-store";

export interface MobileAgentDefaultsDeps {
  agentLaunchDefaults: Pick<AgentLaunchDefaultsStore, "getMasked" | "updateMasked">;
  worktreeSettings: Pick<WorktreeSettingsStore, "get" | "save">;
  /** A stale list remains usable while the Mac checks for new installations. */
  detectInstalledAgents: () => Promise<{ installed: readonly TerminalAgentId[]; pending?: boolean }>;
}

export interface MobileAgentDefaultsSnapshot {
  defaultAgent: string;
  defaultWorktreeMode: boolean;
  agents: Array<{
    id: string;
    label: string;
    installed: boolean;
    installationPending?: true;
    model: string;
    reasoningEffort: string;
    permissionMode: string;
  }>;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly NewSessionEffort[];
const PERMISSIONS = ["default", "read-only", "auto", "full"] as const satisfies readonly NewSessionPermission[];
const SAVE_FIELDS = new Set(["defaultAgent", "defaultWorktreeMode", "agentId", "model", "reasoningEffort", "permissionMode"]);

// WorktreeSettingsStore is keyed by host and repository. Reserve a scope for the profile-wide
// mobile preference so its launch mode cannot change a real repository's settings.
const WORKTREE_DEFAULT_HOST = { id: "moshi-mobile-agent-defaults", address: "localhost", sshPort: 22, username: "" };
const WORKTREE_DEFAULT_REPO = "/";

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength || /\p{Cc}/u.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function parseSave(input: unknown) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Invalid agent defaults request");
  }
  if (Object.keys(input).some((key) => !SAVE_FIELDS.has(key))) {
    throw new Error("Unknown field in agent defaults request");
  }
  const value = input as Record<string, unknown>;
  const selected = optionalString(value.defaultAgent, "defaultAgent", 64);
  const defaultAgent: TerminalAgentId | "" | undefined = selected === "" || isTerminalAgentId(selected) ? selected : undefined;
  if (selected !== undefined && defaultAgent === undefined) {
    throw new Error("Invalid defaultAgent");
  }
  const defaultWorktreeMode = value.defaultWorktreeMode;
  if (defaultWorktreeMode !== undefined && typeof defaultWorktreeMode !== "boolean") {
    throw new Error("Invalid defaultWorktreeMode");
  }
  const agentId = optionalString(value.agentId, "agentId", 64);
  if (agentId !== undefined && !isTerminalAgentId(agentId)) throw new Error("Invalid agentId");
  const model = optionalString(value.model, "model", 160);
  if (model && (!isAgentModelId(model) || !catalogText.safeParse(model).success)) throw new Error("Invalid model");
  const reasoningEffort = optionalString(value.reasoningEffort, "reasoningEffort", 16);
  const effort = EFFORTS.find((option) => option === reasoningEffort);
  if (reasoningEffort && !effort) throw new Error("Invalid reasoningEffort");
  const permissionMode = optionalString(value.permissionMode, "permissionMode", 16);
  const permission = PERMISSIONS.find((option) => option === permissionMode);
  if (permissionMode && !permission) throw new Error("Invalid permissionMode");

  const settings: AgentLaunchDefault = {};
  // Omitted fields keep their stored value. Empty strings remove overrides.
  if (model !== undefined) settings.model = model || undefined;
  if (reasoningEffort !== undefined) settings.effort = effort;
  if (permissionMode !== undefined) settings.permission = permission;
  const hasAgentSettings = Object.keys(settings).length > 0;
  if (hasAgentSettings && agentId === undefined) throw new Error("agentId is required for per-agent settings");
  return {
    defaultAgent,
    defaultWorktreeMode,
    agent: hasAgentSettings && agentId ? { id: agentId, settings } : undefined,
  };
}

export function createMobileAgentDefaultsHandlers({ agentLaunchDefaults, worktreeSettings, detectInstalledAgents }: MobileAgentDefaultsDeps) {
  // Preserve mobile request order across the launch and worktree preference stores.
  let queue = Promise.resolve();
  function run<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async function readSnapshot(): Promise<MobileAgentDefaultsSnapshot> {
    const [defaults, worktree, detection] = await Promise.all([
      agentLaunchDefaults.getMasked(),
      worktreeSettings.get(WORKTREE_DEFAULT_HOST, WORKTREE_DEFAULT_REPO),
      detectInstalledAgents(),
    ]);
    const installed = new Set(detection.installed);
    return {
      defaultAgent: defaults.defaultAgent ?? "",
      defaultWorktreeMode: resolveWorktreeLaunchMode(false, worktree.launchMode),
      agents: terminalAgents.map(({ id, label }) => ({
        id,
        label,
        installed: installed.has(id),
        ...(detection.pending ? { installationPending: true as const } : {}),
        model: catalogText.safeParse(defaults.agents[id]?.model).data ?? "",
        reasoningEffort: defaults.agents[id]?.effort ?? "",
        permissionMode: defaults.agents[id]?.permission ?? "",
      })),
    };
  }

  return {
    get: () => run(readSnapshot),
    async save(input: unknown): Promise<MobileAgentDefaultsSnapshot> {
      const { defaultAgent, defaultWorktreeMode, agent } = parseSave(input);
      return run(async () => {
        if (defaultAgent !== undefined || agent) {
          await agentLaunchDefaults.updateMasked((current) => {
            if (defaultAgent && current.agents[defaultAgent]?.enabled === false) throw new Error("defaultAgent is disabled");
            return {
              ...current,
              ...(defaultAgent !== undefined ? { defaultAgent: defaultAgent || undefined } : {}),
              agents: agent ? {
                ...current.agents,
                [agent.id]: { ...current.agents[agent.id], ...agent.settings },
              } : current.agents,
            };
          });
        }
        if (defaultWorktreeMode !== undefined) {
          await worktreeSettings.save(WORKTREE_DEFAULT_HOST, WORKTREE_DEFAULT_REPO, {
            launchMode: defaultWorktreeMode ? "worktree" : "direct",
          });
        }
        return readSnapshot();
      });
    },
  };
}
