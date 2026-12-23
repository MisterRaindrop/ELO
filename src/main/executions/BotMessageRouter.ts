import type { AgentBackendId } from "../../shared/execution-contracts";
import type { SendBotMessageInput } from "../../shared/bot-contracts";

export interface RouteIncomingBotMessageInput {
  text: string;
  deliveryMode?: SendBotMessageInput["deliveryMode"];
  targetAgentId?: AgentBackendId;
  replyToExecutionId?: string;
  /** The caller supplies only executions belonging to the incoming conversation. */
  activeExecutions: readonly { id: string; agent: AgentBackendId; state: string; waitingFor?: string; target?: string }[];
  availableAgents: readonly { id: AgentBackendId; label: string; available: boolean; enforcesReadOnly: boolean; reason?: string }[];
}

export type BotMessageRoute =
  | { kind: "reply_interaction"; executionId: string }
  | { kind: "parallel_delegate"; targetAgentId: AgentBackendId; readOnly: boolean; reason: string }
  | { kind: "unavailable_agent"; targetAgentId: AgentBackendId; message: string }
  | { kind: "steer"; executionId: string; targetAgentId: AgentBackendId }
  | { kind: "queue"; executionId: string; targetAgentId: AgentBackendId }
  | { kind: "direct" };

// waiting_user covers both plan confirmation and questions in the frozen execution contract.
const interactionStates = new Set(["waiting_user", "waiting_approval", "waiting_question", "waiting_plan"]);
const busyStates = new Set(["queued", "understanding", "running", "busy", "reconnecting", "verifying", ...interactionStates]);
const agentLabels: Record<AgentBackendId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini",
  opencode: "OpenCode",
  deepseek: "DeepSeek",
};
const aliases: Record<string, AgentBackendId> = {
  claude: "claude",
  "claude code": "claude",
  codex: "codex",
  gpt: "codex",
  agy: "antigravity",
  antigravity: "antigravity",
  gemini: "gemini",
  opencode: "opencode",
  deepseek: "deepseek",
};
// ASCII token boundaries still permit Chinese text immediately beside an Agent name.
const agentPattern = /(?<![a-z0-9_])(?:claude\s+code|claude|codex|gpt|agy|antigravity|gemini|opencode|deepseek)(?![a-z0-9_])/giu;
const researchVerb = /(?:调研|研究|调查|排查|检查|查|审核|审查|审阅|评审|复查|对比|比较|分析|了解|看看|看一下|检视|阅读|浏览|验证|\b(?:research|investigate|inspect|check|review|survey|audit|analy[sz]e|explore|compare|read|look\s+(?:at|into|over))\b)/iu;
const parallelIntent = /(?:同时|并行|一起|也|顺便|另外|\b(?:also|parallel|concurrently|simultaneously|meanwhile|too|as\s+well)\b)/iu;
const delegationPrefix = /(?:让|用|请|叫|找|交给|安排|派|\b(?:have|ask|let|get|use))\s*$/iu;
const directResearchSuffix = new RegExp(`^\\s*[,，:：]?\\s*(?:(?:也|同时|并行|一起|顺便|另外|再|帮我|请|来|also|please|to|concurrently|simultaneously)\\s*)*${researchVerb.source}`, "iu");
const negatedPrefix = /(?:不要|不用|无需|不必|别|禁止|不想|\b(?:do\s+not|don't|never))\s*(?:让|用|请|叫|找|安排|派|have|ask|let|get|use)?\s*$/iu;
const negatedSuffix = /^\s*(?:不要|不用|无需|不必|别|\b(?:do\s+not|don't|should\s+not)\b)/iu;
// Research about an implementation or a fix still requests read-only access. Only an action
// at a command boundary ("review and modify", "检查后修复") asks for writes as well.
const writeRequest = /(?:(?:^|[，。；;、,:：\n]|并且|然后|之后|接着|顺便|同时|帮我|请|并|后|再)\s*(?:修复|修改|改动|实现|重构|提交|部署|发布|删除|写入|编辑|安装|开发)|(?:^|[,;:\n]|\b(?:and|then|also|please)\b)\s*(?:fix|modify|change|implement|refactor|commit|deploy|publish|delete|write|edit|install|build)\b)/iu;

/** Describes the requested permission boundary; the dispatch caller must enforce it in the provider. */
export function isReadOnlyResearchIntent(text: string): boolean {
  if (/(?:只读|\bread[ -]only\b)/iu.test(text)) return true;
  return researchVerb.test(text) && !writeRequest.test(text);
}

const followUpWriteIntent = /(?:(?:^|[，。；;、,:：\n]|并且|然后|之后|接着|顺便|同时|帮我|请|现在|直接|立刻|马上|并|后|再)\s*(?:直接|立刻|马上|顺手|去|开始)?\s*(?:修复|修改|改动|改一下|改代码|实现|重构|提交|部署|发布|删除|写入|编辑|安装|开发)|(?:^|[,;:\n]|\b(?:and|then|also|please|now)\b)\s*(?:fix|modify|change|implement|refactor|commit|deploy|publish|delete|write|edit|install|build)\b)/iu;
const negatedWriteIntent = /(?:(?:不要|别|不用|无需|不必|禁止|先不|不)\s*(?:直接|立刻|马上|去)?\s*(?:修复|修改|改代码|改动|写入|编辑|提交|删除|部署|发布|动代码)|\b(?:do\s+not|don't|never|without)\s+(?:fix|modify|change|edit|write|commit|delete|touch)\b)/iu;

/** True when a follow-up explicitly asks to stay read-only or forbids modifying files. */
export function isExplicitReadOnlyRequest(text: string): boolean {
  return /(?:只读|\bread[ -]only\b)/iu.test(text) || negatedWriteIntent.test(text);
}

/** True when a follow-up explicitly asks to write/modify and does not ask to stay read-only. */
export function isWriteRequestIntent(text: string): boolean {
  if (isExplicitReadOnlyRequest(text)) return false;
  return writeRequest.test(text) || followUpWriteIntent.test(text);
}

function acceptsTextReply(execution: RouteIncomingBotMessageInput["activeExecutions"][number]): boolean {
  // Terminal choices are button-only; ordinary follow-ups stay in the busy queue.
  return interactionStates.has(execution.state) && !(execution.state === "waiting_user" && execution.waitingFor === "choice");
}

/** Run before persisting a delivered chat message or entering the busy execution's serial queue. */
export function routeIncomingBotMessage(input: RouteIncomingBotMessageInput): BotMessageRoute {
  const reply = input.activeExecutions.find((execution) => execution.id === input.replyToExecutionId);
  if (reply && acceptsTextReply(reply)) return { kind: "reply_interaction", executionId: reply.id };

  if (!input.replyToExecutionId && input.deliveryMode !== "queue" && input.deliveryMode !== "parallel") {
    const waiting = input.activeExecutions.filter((execution) => acceptsTextReply(execution) && execution.state !== "waiting_approval");
    if (waiting.length === 1) return { kind: "reply_interaction", executionId: waiting[0].id };
  }

  const active = input.activeExecutions.filter((execution) => busyStates.has(execution.state));
  const current = active.find((execution) => execution.id === input.replyToExecutionId)
    ?? active.find((execution) => execution.agent === input.targetAgentId)
    ?? active[0];
  const explicitParallel = input.deliveryMode === "parallel" && input.targetAgentId !== undefined;
  const parallelAgent = explicitParallel ? input.targetAgentId
    : input.deliveryMode !== "queue" && current ? crossAgentResearchTarget(input.text, current.agent) : undefined;
  if (parallelAgent) {
    const agent = input.availableAgents.find((candidate) => candidate.id === parallelAgent);
    const label = agent?.label || agentLabels[parallelAgent] || parallelAgent;
    if (!agent?.available) {
      return {
        kind: "unavailable_agent",
        targetAgentId: parallelAgent,
        message: `${label} 当前不可用（${agent?.reason?.trim() || "未安装或未配置"}），未加入当前队列。`,
      };
    }
    return {
      kind: "parallel_delegate",
      targetAgentId: parallelAgent,
      readOnly: isReadOnlyResearchIntent(input.text),
      reason: explicitParallel ? `按并行模式交给 ${label}` : `检测到跨 Agent 并行调研请求，交给 ${label}`,
    };
  }
  if (input.deliveryMode === "steer" && current) {
    return { kind: "steer", executionId: current.id, targetAgentId: current.agent };
  }
  if (current) return { kind: "queue", executionId: current.id, targetAgentId: current.agent };
  return { kind: "direct" };
}

function crossAgentResearchTarget(text: string, currentAgent: AgentBackendId): AgentBackendId | undefined {
  for (const clause of text.split(/[。！？!?;；\n]/u)) {
    if (!parallelIntent.test(clause)) continue;
    // A fresh RegExp avoids shared lastIndex state across calls to this pure router.
    for (const match of clause.matchAll(new RegExp(agentPattern))) {
      const agent = aliases[match[0].toLowerCase().replace(/\s+/gu, " ")];
      if (agent === currentAgent) continue;
      const prefix = clause.slice(0, match.index);
      const suffix = clause.slice(match.index + match[0].length);
      if (negatedPrefix.test(prefix) || negatedSuffix.test(suffix) || !researchVerb.test(suffix)) continue;
      if (delegationPrefix.test(prefix) || directResearchSuffix.test(suffix)) return agent;
    }
  }
  return undefined;
}
