import type { NewSessionPermission } from "./contracts";
import { isStructuredChatAgentId, structuredChatPermissions, type StructuredChatAgentId } from "./agent-catalog";

export interface StructuredAgentCapability {
  /** Whether Moshi wraps the local process in an OS-level sandbox (e.g. Seatbelt/Bubblewrap). */
  enforcesOsSandbox: boolean;
  /** Whether read-only permission is enforced by OS/provider sandbox rather than voluntary callbacks. */
  enforcesReadOnly: boolean;
  /** Permission levels baked into CLI launch flags/env that cannot be revoked without restarting. */
  launchBoundPermissions: readonly NewSessionPermission[];
  /** Whether the agent is disabled in the current build (e.g. Claude SDK stub). */
  disabledInBuild?: boolean;
  /** Whether native terminal fork/resume (`claude --resume` / `codex fork`) is supported. */
  supportsNativeTerminalResume: boolean;
}

const LAUNCH_BOUND_BY_AGENT: Partial<Record<StructuredChatAgentId, readonly NewSessionPermission[]>> = {
  antigravity: ["full", "read-only"],
  gemini: ["full"],
  grok: ["full"],
  "qwen-code": ["full"],
  copilot: ["full"],
  cline: ["full"],
  codebuddy: ["full"],
  goose: ["full"],
};

const PERMISSION_RANK: Record<NewSessionPermission, number> = {
  "read-only": 0,
  default: 1,
  auto: 2,
  full: 3,
};

export function permissionRank(permission: NewSessionPermission): number {
  return PERMISSION_RANK[permission] ?? 1;
}

export function structuredAgentCapability(agent: string): StructuredAgentCapability {
  if (agent === "codex") {
    return {
      enforcesOsSandbox: true,
      enforcesReadOnly: true,
      launchBoundPermissions: [],
      supportsNativeTerminalResume: true,
    };
  }
  if (agent === "claude") {
    return {
      enforcesOsSandbox: false,
      enforcesReadOnly: true,
      launchBoundPermissions: ["full"],
      supportsNativeTerminalResume: true,
    };
  }
  const bound = isStructuredChatAgentId(agent) ? (LAUNCH_BOUND_BY_AGENT[agent] ?? []) : [];
  return {
    enforcesOsSandbox: false,
    enforcesReadOnly: false,
    launchBoundPermissions: bound,
    supportsNativeTerminalResume: false,
  };
}

export function supportsNativeTerminalResume(agent: string): boolean {
  return structuredAgentCapability(agent).supportsNativeTerminalResume;
}

/**
 * Returns true when switching from `launchPermission` to `nextPermission` requires restarting
 * the live process to drop launch-bound flags (e.g. `--dangerously-skip-permissions` / `--yolo` / `--sandbox`).
 */
export function needsRestartToApplyPermission(
  agent: string,
  launchPermission: NewSessionPermission,
  nextPermission: NewSessionPermission,
): boolean {
  if (launchPermission === nextPermission) return false;
  const capability = structuredAgentCapability(agent);
  // Leaving a launch-bound permission (e.g. --dangerously-skip-permissions / --yolo / --sandbox)
  // requires restarting the process so the baked CLI flag is dropped.
  if (capability.launchBoundPermissions.includes(launchPermission)) return true;
  // Entering a stricter launch-bound read-only sandbox also requires a restart so the flag is applied.
  if (nextPermission === "read-only" && capability.launchBoundPermissions.includes("read-only")) return true;
  return false;
}

export type PermissionSwitchVerdict =
  | {
      allowed: true;
      targetPermission: NewSessionPermission;
      requiresConfirmation: boolean;
      warning?: string;
    }
  | {
      allowed: false;
      reason: string;
    };

/**
 * Evaluates permission and sandbox equivalence when switching a chat from `sourceAgent` to `targetAgent`.
 * Rules:
 * - Never escalate permission rank compared to `currentPermission`.
 * - Never inherit target agent's stored launch defaults.
 * - If OS sandbox is required (`requireOsSandbox`), reject targets that do not enforce OS sandbox.
 * - If `currentPermission === "read-only"` and target cannot enforce read-only at OS/provider level,
 *   require explicit user confirmation (or reject if unconfirmed).
 */
export function evaluateCrossAgentPermission(input: {
  sourceAgent: string;
  targetAgent: string;
  currentPermission: NewSessionPermission;
  requireOsSandbox?: boolean;
  confirmedRelaxation?: boolean;
}): PermissionSwitchVerdict {
  const { sourceAgent, targetAgent, currentPermission, requireOsSandbox = false, confirmedRelaxation = false } = input;
  const sourceCap = structuredAgentCapability(sourceAgent);
  const targetCap = structuredAgentCapability(targetAgent);
  if (targetCap.disabledInBuild) {
    return { allowed: false, reason: "目标 Agent 在当前构建中未启用结构化聊天" };
  }
  if (requireOsSandbox && !targetCap.enforcesOsSandbox) {
    return { allowed: false, reason: "当前会话要求 OS 沙箱隔离，目标 Agent 不支持等价沙箱，已阻止切换" };
  }
  if (!isStructuredChatAgentId(targetAgent)) {
    return { allowed: false, reason: "目标 Agent 不支持结构化聊天" };
  }
  const allowedTargetPerms = structuredChatPermissions(targetAgent);
  // Pick the highest allowed target permission that does NOT exceed currentPermission.
  let targetPermission: NewSessionPermission = currentPermission;
  if (!allowedTargetPerms.includes(targetPermission)) {
    const currentRank = permissionRank(currentPermission);
    const nonEscalating = allowedTargetPerms
      .filter((perm) => permissionRank(perm) <= currentRank)
      .sort((a, b) => permissionRank(b) - permissionRank(a));
    if (nonEscalating.length === 0) {
      return { allowed: false, reason: "目标 Agent 不支持不高于当前权限的安全档位，已阻止切换" };
    }
    targetPermission = nonEscalating[0]!;
  }
  if (currentPermission === "read-only" && sourceCap.enforcesReadOnly && !targetCap.enforcesReadOnly) {
    if (!confirmedRelaxation) {
      return {
        allowed: true,
        targetPermission,
        requiresConfirmation: true,
        warning: "目标 Agent 通过客户端审批而非强制只读沙箱执行只读策略，继续切换前需确认。",
      };
    }
  }
  return {
    allowed: true,
    targetPermission,
    requiresConfirmation: false,
  };
}
