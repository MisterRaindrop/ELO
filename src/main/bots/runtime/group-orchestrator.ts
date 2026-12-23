export interface GroupPlanNode {
  id: string;
  toBotId: string;
  title: string;
  goal: string;
  dependsOn: string[];
  state: "pending" | "ready" | "running" | "completed" | "failed" | "skipped" | "cancelled";
  summary?: string;
  error?: string;
}

export interface GroupPlanState {
  planId: string;
  conversationId: string;
  leadBotId: string;
  originalUserRequest: string;
  nodes: GroupPlanNode[];
  version: number;
  createdAt: number;
  updatedAt: number;
}

// Match the handoff result and failure budgets. The original request is always kept verbatim.
const SUMMARY_LIMIT = 12_000;
const ERROR_LIMIT = 1_000;

type NodeInput = Pick<GroupPlanNode, "id" | "toBotId" | "title" | "goal"> & { dependsOn: readonly string[] };
export type GroupPlanInput = Pick<GroupPlanState, "planId" | "conversationId" | "leadBotId" | "originalUserRequest"> & {
  nodes: readonly NodeInput[];
};
interface GroupMembers {
  memberBotIds: readonly string[] | ReadonlySet<string>;
}

export type GroupPlanValidation =
  | { ok: true; topologicalOrder: string[] }
  | { ok: false; error: string; cyclePath?: string[] };

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Every node left by Kahn has an unresolved prerequisite. Follow those edges until one repeats. */
function findCycle(nodes: Map<string, NodeInput>, remaining: Map<string, number>): string[] {
  const seen = new Map<string, number>();
  const path: string[] = [];
  let id = [...remaining.keys()].find(key => remaining.get(key)! > 0)!;
  while (!seen.has(id)) {
    seen.set(id, path.length);
    path.push(id);
    id = nodes.get(id)!.dependsOn.find(key => remaining.get(key)! > 0)!;
  }
  return [...path.slice(seen.get(id)), id];
}

export function validateGroupPlan(plan: GroupPlanInput, { memberBotIds }: GroupMembers): GroupPlanValidation {
  if (!nonblank(plan?.originalUserRequest)) return { ok: false, error: "Missing originalUserRequest" };
  if (!nonblank(plan.planId) || !nonblank(plan.conversationId) || !nonblank(plan.leadBotId)) {
    return { ok: false, error: "Missing planId, conversationId or leadBotId" };
  }
  if (!Array.isArray(plan.nodes) || !plan.nodes.length) return { ok: false, error: "Group plan requires at least one node" };
  const members = new Set(memberBotIds);
  const nodes = new Map<string, NodeInput>();
  for (const node of plan.nodes) {
    if (!nonblank(node?.id)) return { ok: false, error: "Missing node id" };
    if (nodes.has(node.id)) return { ok: false, error: `Duplicate node id: ${node.id}` };
    if (!nonblank(node.toBotId) || !members.has(node.toBotId)) {
      return { ok: false, error: `Invalid toBotId for ${node.id}: ${node.toBotId}` };
    }
    if (!nonblank(node.title) || !nonblank(node.goal) || !Array.isArray(node.dependsOn)) {
      return { ok: false, error: `Invalid title, goal or dependsOn for ${node.id}` };
    }
    nodes.set(node.id, node);
  }

  // Sort once so both the initial queue and every list of successors are stable across declarations.
  const remaining = new Map<string, number>();
  const successors = new Map<string, string[]>();
  const topologicalOrder: string[] = [];
  for (const id of [...nodes.keys()].sort()) {
    const dependencies = new Set(nodes.get(id)!.dependsOn);
    for (const dependency of dependencies) {
      if (!nodes.has(dependency)) return { ok: false, error: `Unknown dependency ${dependency} for ${id}` };
      const children = successors.get(dependency) ?? [];
      children.push(id);
      successors.set(dependency, children);
    }
    remaining.set(id, dependencies.size);
    if (!dependencies.size) topologicalOrder.push(id);
  }
  for (const id of topologicalOrder) {
    for (const child of successors.get(id) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (!count) topologicalOrder.push(child);
    }
  }
  if (topologicalOrder.length !== nodes.size) {
    const cyclePath = findCycle(nodes, remaining);
    return { ok: false, error: `Dependency cycle: ${cyclePath.join(" -> ")}`, cyclePath };
  }
  return { ok: true, topologicalOrder };
}

function orderedNodes<T extends NodeInput>(plan: Omit<GroupPlanInput, "nodes"> & { nodes: readonly T[] }, members: GroupMembers): T[] {
  const result = validateGroupPlan(plan, members);
  if (!result.ok) throw new Error(result.error);
  const byId = new Map(plan.nodes.map(node => [node.id, node] as const));
  return result.topologicalOrder.map(id => byId.get(id)!);
}

function requireNode(state: GroupPlanState, id: string, ...allowed: GroupPlanNode["state"][]): GroupPlanNode {
  const node = state.nodes.find(node => node.id === id);
  if (!node) throw new Error(`Unknown group node: ${id}`);
  if (!allowed.includes(node.state)) throw new Error(`Cannot update ${id} from ${node.state}`);
  return node;
}

/** State is always stored in topological order. The caller persists each new version before dispatch. */
export class GroupOrchestrator {
  constructor(private readonly now: () => number = Date.now) {}

  createPlan(input: GroupPlanInput, members: GroupMembers): GroupPlanState {
    const nodes = orderedNodes(input, members);
    const now = this.now();
    return {
      planId: input.planId, conversationId: input.conversationId, leadBotId: input.leadBotId,
      originalUserRequest: input.originalUserRequest, version: 1, createdAt: now, updatedAt: now,
      nodes: nodes.map(({ id, toBotId, title, goal, dependsOn }) => ({
        id, toBotId, title, goal, dependsOn: [...new Set(dependsOn)], state: dependsOn.length ? "pending" : "ready",
      })),
    };
  }

  /** Selection only. A slot is occupied from markNodeRunning until the node finishes. */
  claimNextReadyNodes(state: GroupPlanState, maxConcurrency = Infinity): GroupPlanNode[] {
    const running = state.nodes.filter(node => node.state === "running").length;
    const slots = Math.max(0, Math.floor(maxConcurrency) - running);
    return state.nodes.filter(node => node.state === "ready").slice(0, slots);
  }

  markNodeRunning(state: GroupPlanState, nodeId: string): GroupPlanState {
    const target = requireNode(state, nodeId, "ready");
    return this.update(state, state.nodes.map(node => node === target ? { ...node, state: "running" } : node));
  }

  markNodeCompleted(state: GroupPlanState, nodeId: string, summary: string): GroupPlanState {
    const target = requireNode(state, nodeId, "running");
    const completed = new Set(state.nodes.filter(node => node.state === "completed").map(node => node.id));
    completed.add(nodeId);
    return this.update(state, state.nodes.map(node => {
      if (node === target) return { ...node, state: "completed", summary: summary.slice(0, SUMMARY_LIMIT) };
      if (node.state === "pending" && node.dependsOn.every(id => completed.has(id))) return { ...node, state: "ready" };
      return node;
    }));
  }

  markNodeFailed(
    state: GroupPlanState, nodeId: string, error: string, { cascadeSkipDependents = true }: { cascadeSkipDependents?: boolean } = {},
  ): GroupPlanState {
    const target = requireNode(state, nodeId, "ready", "running");
    const blocked = new Set([nodeId]);
    return this.update(state, state.nodes.map(node => {
      if (node === target) return { ...node, state: "failed", error: error.slice(0, ERROR_LIMIT) };
      if (cascadeSkipDependents && node.state === "pending" && node.dependsOn.some(id => blocked.has(id))) {
        blocked.add(node.id);
        return { ...node, state: "skipped", error: `Dependency failed: ${nodeId}` };
      }
      return node;
    }));
  }

  cancelPlan(state: GroupPlanState): GroupPlanState {
    const active = (node: GroupPlanNode) => node.state === "pending" || node.state === "ready" || node.state === "running";
    if (!state.nodes.some(active)) return state;
    return this.update(state, state.nodes.map(node => active(node) ? { ...node, state: "cancelled" } : node));
  }

  /** One compact snapshot holds the lead's results and the exact remaining instructions, without an event log. */
  serializeSummary(state: GroupPlanState): string {
    return JSON.stringify(state);
  }

  /** Recheck current membership and prerequisites. Running nodes await reconciliation and are never reissued. */
  deserializeSummary(summary: string, members: GroupMembers): GroupPlanState {
    const state: GroupPlanState = JSON.parse(summary);
    const nodes = orderedNodes(state, members);
    if (!Number.isSafeInteger(state.version) || state.version < 1 ||
        !Number.isFinite(state.createdAt) || !Number.isFinite(state.updatedAt)) {
      throw new Error("Invalid group plan version or timestamps");
    }
    const completed = new Set<string>();
    for (const node of nodes) {
      const unblocked = node.dependsOn.every(id => completed.has(id));
      if ((node.summary !== undefined && typeof node.summary !== "string") ||
          (node.error !== undefined && typeof node.error !== "string") ||
          !["pending", "ready", "running", "completed", "failed", "skipped", "cancelled"].includes(node.state) ||
          (node.state === "pending" && unblocked) ||
          (["ready", "running", "completed", "failed"].includes(node.state) && !unblocked)) {
        throw new Error(`Invalid persisted state for ${node.id}`);
      }
      if (node.state === "completed") completed.add(node.id);
    }
    return { ...state, nodes };
  }

  private update(state: GroupPlanState, nodes: GroupPlanNode[]): GroupPlanState {
    return { ...state, nodes, version: state.version + 1, updatedAt: this.now() };
  }
}
