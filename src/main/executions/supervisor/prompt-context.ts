import type { BotConversationRecord, BotHandoffRecord, BotMessageRecord, BotRecord, MessageAttachment, NativeAgentQuestion } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import { agentBackendLabel, verificationKind, type ExecutionWorkItem, type WorkItemOutcome } from "../../../shared/execution-contracts";
import { SKILLS_INLINE_BUDGET, skillFrontMatter } from "../../bots/bot-skills";
import type { BrainContext, BrainDecision } from "../BotBrain";
import type { SupervisorOptions } from "../BotSupervisor";
import { explicitChoiceRequest } from "../choice-request";
import type { ExecutionStore } from "../ExecutionStore";

/** The latest agent turns and user context included in a brain request. */
export function executionHistory(events: ReturnType<ExecutionStore["events"]>, language?: Language): { history: BrainContext["history"]; attachments: string[] } {
  const history: BrainContext["history"] = [];
  const attachments: string[] = [];
  for (const event of events.slice(-24)) {
    const text = event.kind === "user_message_queued" && typeof event.detail?.typed === "string"
      ? event.detail.typed
      : typeof event.detail?.text === "string" ? event.detail.text : undefined;
    if (event.kind === "instruction") history.push({ instruction: text });
    else if (event.kind === "reply") history.push({ reply: text });
    else if (event.kind === "interrupted") history.push({ note: (language === "en" ? "The agent's turn was interrupted." : "Agent 的这一轮被中断") });
    else if (event.kind === "user_note" || event.kind === "user_answer" || event.kind === "user_message_queued") {
      history.push({ note: (language === "en" ? `The user said: ${text}` : `用户说：${text}`) });
      if (typeof event.detail?.attachments === "string") attachments.push(event.detail.attachments);
    }
    else if (event.kind === "approval_decided") history.push({ note: (language === "en" ? `${event.detail?.decision === "approved" ? "Approved" : "Denied"} command: ${String(event.detail?.command ?? "")}` : `${event.detail?.decision === "approved" ? "已批准" : "已拒绝"}命令：${String(event.detail?.command ?? "")}`) });
  }
  return { history: history.slice(-12), attachments };
}

/** A local date and time such as "10-23 03:15" for chat messages. */
export function clockText(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** The user's last message before a reply, bounded for use in handoffs and routing. */
export function lastUserText(messages: readonly BotMessageRecord[], beforeId: string): string | undefined {
  const end = messages.findIndex((message) => message.id === beforeId);
  const found = (end < 0 ? messages : messages.slice(0, end)).filter((message) => message.sender === "me").at(-1);
  return found ? clip(found.text, 2_000) : undefined;
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function workItemDigest(items: readonly ExecutionWorkItem[], language?: Language): string {
  return items.map((item, index) => `${index + 1}. **${item.title}** · ${workItemOutcomeLabel(item.outcome ?? "succeeded", verificationKind(item.verification), language)}\n${item.result ?? (language === "en" ? "Complete" : "已完成")}`).join("\n\n");
}

/** Only a result Moshi checked itself is "verified"; one it merely accepted says so. */
export function workItemOutcomeLabel(outcome: WorkItemOutcome, checked: ReturnType<typeof verificationKind>, language?: Language): string {
  switch (outcome) {
    case "succeeded": return checked === "commands" ? (language === "en" ? "Verified" : "已验证") : checked === "inspected" ? (language === "en" ? "Checked by the bot" : "Bot 已核实") : (language === "en" ? "Completed without independent verification" : "已完成，未独立验收");
    case "not_reproduced": return (language === "en" ? "Could not reproduce" : "未复现");
    case "insufficient_environment": return (language === "en" ? "Insufficient environment" : "条件不足");
    case "blocked": return (language === "en" ? "Blocked by an external dependency" : "外部阻塞");
    case "skipped": return (language === "en" ? "Skipped" : "已跳过");
    case "failed": return (language === "en" ? "Failed" : "失败");
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** As much as Core accepts for a message's attachments (see `parseAttachments`), so nothing accepted is cut again. */
const ATTACHMENT_CONTEXT_LIMIT = 20_000;

/** What the brain reads about tasks, columns and hosts the user attached to a message. */
export function describeAttachments(items: readonly MessageAttachment[], language?: Language): string {
  const kinds = { task: (language === "en" ? "Task" : "任务"), stage: (language === "en" ? "Task column" : "整列任务"), host: (language === "en" ? "Host" : "主机"), file: (language === "en" ? "File" : "文件"), image: (language === "en" ? "Image" : "图片") } as const;
  return [(language === "en" ? "User attachments:" : "用户附带了："), ...items.map((item) => (language === "en" ? `- ${kinds[item.kind]}: ${item.label}${item.kind === "image" ? " (attached to the message)" : ""}${item.context ? `\n${clip(item.context, ATTACHMENT_CONTEXT_LIMIT).replace(/^/gmu, "  ")}` : ""}` : `- ${kinds[item.kind]}：${item.label}${item.kind === "image" ? "（随消息附上）" : ""}${item.context ? `\n${clip(item.context, ATTACHMENT_CONTEXT_LIMIT).replace(/^/gmu, "  ")}` : ""}`))].join("\n");
}

/**
 * The user's dispatch rules as an Agent reads them: in the user's own turn, so Claude Code's auto
 * mode and Codex both take them as the user's instructions. Empty when the user wrote none.
 */
export function agentRulesNote(rules: string, language?: Language): string {
  const text = rules.trim();
  return text ? (language === "en" ? `\n\nThe user wrote these rules for all agents in Moshi settings. Follow them as the user's instructions. If a rule requires confirmation, stop and wait for the user's answer before proceeding:\n${clip(text, 6_000)}` : `\n\n用户本人的规则（用户在 Moshi 设置里写给所有 Agent 的要求，和用户亲口说的一样；照它办。它要求先问的事，停下来问用户，等用户答复后再做，不要自己做）：\n${clip(text, 6_000)}`) : "";
}

/** What the recipient receives: the request, and the previous Bot's whole (bounded) result as evidence. */
export function handoffPrompt(handoff: Pick<BotHandoffRecord, "hop" | "evidence">, language?: Language): string {
  const evidence = handoff.evidence;
  const source = evidence.target
    ? (language === "en" ? `Source: ${evidence.target}${evidence.provider ? ` (${agentBackendLabel(evidence.provider)}` : " ("}${evidence.sessionIsolation === "shared_legacy" ? ", shared legacy tmux session" : ", independent native session"}${evidence.nativeSessionId ? `, session ${evidence.nativeSessionId}` : ""})` : `来源：${evidence.target}${evidence.provider ? `（${agentBackendLabel(evidence.provider)}` : "（"}${evidence.sessionIsolation === "shared_legacy" ? "，旧版 tmux 共享会话" : "，独立原生会话"}${evidence.nativeSessionId ? `，会话 ${evidence.nativeSessionId}` : ""}）`)
    : (language === "en" ? "Source: group chat reply" : "来源：群聊回复");
  const items = evidence.workItems?.length
    ? (language === "en" ? `\nWork items:\n${evidence.workItems.map((item) => `- ${item.title}: ${item.state}${item.outcome ? `/${item.outcome}` : ""}${item.result ? `; ${item.result}` : ""}`).join("\n")}` : `\n工作项：\n${evidence.workItems.map((item) => `- ${item.title}：${item.state}${item.outcome ? `/${item.outcome}` : ""}${item.result ? `；${item.result}` : ""}`).join("\n")}`)
    : "";
  const checks = evidence.verification
    ? (language === "en" ? `\nAcceptance: ${evidence.verification.passed ? "Passed" : "Failed"}${evidence.verification.checks.length ? ` (${evidence.verification.checks.map((check) => `${check.command} → ${check.exitCode}`).join("; ")})` : ""}` : `\n验收：${evidence.verification.passed ? "通过" : "未通过"}${evidence.verification.checks.length ? `（${evidence.verification.checks.map((check) => `${check.command} → ${check.exitCode}`).join("；")}）` : ""}`)
    : "";
  const dependencies = evidence.dependencies?.length
    ? ["", (language === "en" ? "These dependency tasks finished before this task. Their results follow:" : "这项任务排在下面这些任务之后，它们已经完成，结果如下："), ...evidence.dependencies.map((dependency) => (language === "en" ? `<<<${dependency.botName}'s result (task: ${dependency.task})\n${dependency.result}\n${dependency.botName}'s result>>>` : `<<<${dependency.botName} 的结果（任务：${dependency.task}）\n${dependency.result}\n${dependency.botName} 的结果>>>`))]
    : [];
  const others = evidence.attempt?.members.filter((name) => name !== evidence.toBotName) ?? [];
  const attempt = evidence.attempt ? [
    "",
    (language === "en" ? `This is attempt ${evidence.attempt.index} of ${evidence.attempt.of} requested by the user. Complete the task independently${others.length ? `, alongside ${others.join(", ")}` : ""}. The lead will compare attempts and the user will choose one.` : `这是用户要求的多份尝试之一（第 ${evidence.attempt.index}/${evidence.attempt.of} 份）：同一个任务${others.length ? `也交给了 ${others.join("、")}，` : ""}各自独立完成，做完由主管对比，用户选用其中一份。`),
    (language === "en" ? "Work independently. In your final reply list the files changed, the verification commands and results, and any remaining work or risks. Leave changes in your worktree so Moshi can commit them to this attempt's branch." : "请独立做完，不用参考别人的做法。做完在回复里写清：改了哪些文件、怎么验证的（跑了哪些命令、结果如何）、还有什么风险或没做完的。改动留在你的工作目录里即可，Moshi 会替你提交到这份尝试自己的分支。"),
  ] : [];
  return [
    (language === "en" ? `[Moshi handoff · hop ${handoff.hop}] ${evidence.fromBotName} handed work to you (${evidence.toBotName}).` : `[Moshi 接力 · 第 ${handoff.hop} 跳] ${evidence.fromBotName} 把工作交给你（${evidence.toBotName}）。`),
    ...(evidence.userRequest ? [(language === "en" ? `Original user request: ${evidence.userRequest}` : `用户最初的要求：${evidence.userRequest}`), ""] : []),
    (language === "en" ? "Handoff request:" : "交接请求："),
    evidence.request,
    ...attempt,
    ...dependencies,
    "",
    (language === "en" ? `Use ${evidence.fromBotName}'s full result below as evidence and context. Follow the handoff request and build on the completed work:` : `以下是 ${evidence.fromBotName} 的完整结果，作为证据和上下文；请按交接请求处理，不要重复上一位已经完成的工作：`),
    (language === "en" ? "<<<Previous bot result" : "<<<上一位 Bot 的结果"),
    evidence.result,
    (language === "en" ? "Previous bot result>>>" : "上一位 Bot 的结果>>>"),
    `${source}${items}${checks}`,
  ].join("\n");
}

/** Prompt that continues an Agent session with the user's answers; secret answers stay out of the stored copy. */
export function answerPrompt(questions: readonly NativeAgentQuestion[], answers: Record<string, string[]>, language?: Language): { full: string; redacted: string } {
  const line = (question: NativeAgentQuestion, secret: boolean): string =>
    (language === "en" ? `- ${question.header} (${question.question}): ${secret && question.secret ? "[Secret answer submitted in Moshi]" : answers[question.id].join(", ")}` : `- ${question.header}（${question.question}）：${secret && question.secret ? "[保密答案已在 Moshi 中提交]" : answers[question.id].join("、")}`);
  const build = (secret: boolean): string => [(language === "en" ? "The user answered your questions:" : "用户回答了你刚才的提问："), ...questions.map((question) => line(question, secret)), (language === "en" ? "Continue based on these answers." : "请根据这些选择继续。")].join("\n");
  return { full: build(false), redacted: build(true) };
}

/** Questions stored with a card, validated before they are trusted again after a restart. */
export function validQuestions(value: unknown): NativeAgentQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const question = item as Partial<NativeAgentQuestion>;
    if (typeof question.id !== "string" || typeof question.header !== "string" || typeof question.question !== "string" || !Array.isArray(question.options)) return [];
    return [question as NativeAgentQuestion];
  });
}

/** The Bot's own choice request as a structured card: the brain's options, or a numbered list it wrote. */
export function botChoiceQuestions(decision: BrainDecision, language?: Language): NativeAgentQuestion[] | undefined {
  const options = (decision.options ?? []).filter((option) => option.label.trim()).slice(0, 12)
    .map((option) => ({ label: option.label.trim().slice(0, 200), ...(option.description?.trim() ? { description: option.description.trim().slice(0, 500) } : {}) }));
  if (options.length >= 2) {
    return [{ id: "bot-choice", header: (language === "en" ? "Your selection is required" : "需要你选择"), question: clip(decision.message, 2_000) || (language === "en" ? "Select an option." : "请选择"), options, allowOther: true, ...(decision.multiSelect ? { multiSelect: true } : {}) }];
  }
  const parsed = explicitChoiceRequest(decision.message, "bot-choice", language);
  return parsed ? [parsed] : undefined;
}

/** A board task as it is linked: enough to start its thread. */
export interface TaskBrief {
  id: string;
  title: string;
  description?: string;
  checklist?: Array<{ title: string; done: boolean }>;
}

/** A board task as the Bot reads it in the task's thread. */
export function taskPrompt(task: TaskBrief, language?: Language): string {
  const checklist = task.checklist?.length ? (language === "en" ? `\n\nChecklist:\n${task.checklist.map((item) => `${item.done ? "☑" : "☐"} ${item.title}`).join("\n")}` : `\n\n检查项：\n${task.checklist.map((item) => `${item.done ? "☑" : "☐"} ${item.title}`).join("\n")}`) : "";
  return clip((language === "en" ? `Board task: ${task.title}${task.description?.trim() ? `\n\n${task.description.trim()}` : ""}${checklist}` : `看板任务：${task.title}${task.description?.trim() ? `\n\n${task.description.trim()}` : ""}${checklist}`), 20_000);
}

/** A thread's task, which its executions are linked to so the board shows how it goes. */
export function threadTask(conversation: BotConversationRecord): string[] {
  return conversation.taskId ? [conversation.taskId] : [];
}

/** The pasted images a message carries. */
export function imageIds(message: BotMessageRecord): string[] {
  return message.meta?.kind === "attachments" ? message.meta.items.filter((item) => item.kind === "image").map((item) => item.id) : [];
}

/** One lookup in a few words, for the note under a reply. */
export function lookupLabel(tool: string, args: Record<string, unknown>, language?: Language): string {
  const text = (key: string): string => typeof args[key] === "string" ? clip(oneLine(args[key] as string), 40) : "";
  switch (tool) {
    case "list_tasks": return text("query") ? (language === "en" ? `Board tasks ("${text("query")}")` : `看板任务（“${text("query")}”）`) : (language === "en" ? "Board tasks" : "看板任务");
    case "get_task": return (language === "en" ? "Task details" : "任务详情");
    case "list_conversations": return (language === "en" ? "Conversation list" : "对话列表");
    case "read_conversation": return (language === "en" ? "Conversation history" : "对话记录");
    case "search_messages": return (language === "en" ? `Search "${text("query")}"` : `搜索“${text("query")}”`);
    case "list_executions": return (language === "en" ? "Agent executions" : "Agent 执行");
    case "get_execution": return (language === "en" ? "Execution details" : "执行详情");
    case "list_sessions": return (language === "en" ? "Terminal sessions" : "终端会话");
    case "read_session": return (language === "en" ? "Terminal screen" : "终端屏幕");
    case "read_agent_chat": return text("query") ? (language === "en" ? `Agent conversation ("${text("query")}")` : `Agent 对话（“${text("query")}”）`) : (language === "en" ? "Agent conversation" : "Agent 对话");
    case "tasks_overview": return Array.isArray(args.tasks) && args.tasks.length ? (language === "en" ? `Status of ${args.tasks.length} tasks` : `${args.tasks.length} 个任务的现状`) : (language === "en" ? "Linked task status" : "关联任务的现状");
    case "item_list": return (language === "en" ? "Item list" : "事项列表");
    case "item_show": return (language === "en" ? "Item details" : "事项详情");
    default: return tool;
  }
}

export function replyLanguageNote(language: Language | undefined): string {
  return language === "en" ? "\n\nReply in English." : "\n\n（请用中文回复。）";
}

export function englishSkillsNote(skills: NonNullable<SupervisorOptions["botSkills"]>, bot: BotRecord, where: "local" | "remote"): string {
  const available = skills.list!(bot.id);
  if (!available.length) return "";
  const heading = `\n\nBot "${bot.name}" has its own skills. Follow relevant SKILL.md instructions when they apply to the task.`;
  if (where === "local") {
    return `${heading}\n${available.map((skill) => `- ${skill.name}: ${skill.description} → read ${skill.path}`).join("\n")}`;
  }
  let room = SKILLS_INLINE_BUDGET;
  const parts: string[] = [];
  const omitted: string[] = [];
  for (const skill of available) {
    let body = "";
    try {
      body = skillFrontMatter(skills.read!(bot.id, skill.name).text)?.body.trim() ?? "";
    } catch { /* Removed after listing. */ }
    const part = `### ${skill.name}\n${skill.description}\n\n${body}`;
    if (part.length > room) {
      omitted.push(skill.name);
      continue;
    }
    parts.push(part);
    room -= part.length;
  }
  return `${heading}\n\n${parts.join("\n\n")}${omitted.length ? `\n\n(Skills omitted for length: ${omitted.join(", ")})` : ""}`;
}
