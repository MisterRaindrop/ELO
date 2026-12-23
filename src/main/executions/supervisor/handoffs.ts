import type { BotConversationRecord, BotHandoffEvidence, BotHandoffRecord, BotHandoffState, BotMessageMeta, BotMessageRecord, BotRecord, GroupBoardEntry } from "../../../shared/bot-contracts";
import { handoffStateLabels } from "../../../shared/bot-contracts";
import type { Language } from "../../../shared/contracts";
import { isActiveExecution, type ExecutionWorktree, type TakeoverTarget } from "../../../shared/execution-contracts";
import { postPeerAnswer } from "../../bots/bot-group-peer-answer";
import { replyExcerpt } from "../../bots/bot-group-reply";
import type { BrainContext, LeadAttempts } from "../BotBrain";
import type { SupervisorOptions } from "../BotSupervisor";
import { authoredText } from "../choice-request";
import type { StoredExecution } from "../ExecutionStore";
import { leadMayDispatch, mentionedBots } from "../group-routing";
import { commitAttempt, isGitRepository, worktreeDiff, worktreeSummary } from "../Worktrees";
import { clip, errorText, lastUserText, oneLine } from "./prompt-context";
import type { ResolvedTarget, SupervisorWorkspace } from "./workspace";

/** Bot-to-Bot handoff budget: hops in one chain, recipients per reply, and handoffs per chain. */
const MAX_HANDOFF_HOPS = 4;

const MAX_HANDOFF_FANOUT = 2;

/** A lead's explicit dispatch may split work across more members than a member's @ reply. */
const MAX_LEAD_DISPATCH = 4;

const MAX_HANDOFFS_PER_CHAIN = 8;

const HANDOFF_RESULT_LIMIT = 12_000;

/** What the lead's summary may quote of all its members' results together. */
const SUMMARY_RESULT_BUDGET = 24_000;

/** One entry of a lead's dispatch; `attempt` marks one of several members doing the same task. */
export type LeadRecipient = { bot: BotRecord; request: string; after: string[]; readOnly?: boolean; attempt?: { index: number; of: number; members: string[] } };

/** Parallel attempts of one task, when the user asks for them. */
const MIN_ATTEMPTS = 2;

const MAX_ATTEMPTS = 4;

/** A finished group of attempts stays offered to the lead this long, or for this many user messages without a pick. */
const ATTEMPT_PICK_MS = 24 * 60 * 60 * 1000;

const ATTEMPT_PICK_MESSAGES = 3;

/**
 * Words that really ask for several attempts of one task ("各做一份", "并行做 3 份", "让两个人分别实现",
 * "best of 3"): the quote the lead's brain gives must contain one, not just any piece of the message.
 */
const ATTEMPT_REQUEST = /各(?:自)?(?:做|写|实现|出|来|试)|[两二三四2-4几多]\s*份|分别(?:做|写|实现|试)|并行(?:做|写|实现|尝试|试)|多份尝试|best[\s-]*of[\s-]*[2-4]|in\s+parallel|each\s+(?:do|write|implement|try)/iu;

/** What the lead's comparison may quote of all the attempts' diffs together. */
const ATTEMPT_DIFF_BUDGET = 24_000;

const HELD_PREFIX = "没有可用执行环境";

const HELD_PREFIX_EN = "No execution environment available";

/**
 * Moshi's note a Bot replies to; `onReply` gets the plain reply that turn posted, and why it failed if it
 * did (connectors). `allowed` is asked again as the turn starts: a sender Who can ask stopped taking meanwhile wakes nothing.
 */
export type ChatNote = { from: string; text: string; onReply?: (message: BotMessageRecord | null, failure?: string) => void; allowed?: () => boolean };

type HandoffOptions = Pick<SupervisorOptions, "agentBackends" | "bots" | "brain" | "mayAskBot" | "store">;

interface HandoffCallbacks {
  now(): number;
  getLanguage(): Language | undefined;
  replyHalted(conversationId: string, botId: string): boolean;
  run(key: string, work: () => Promise<void>): void;
  chatAs(conversationId: string, bot: BotRecord, isLead: boolean, handoff?: BotHandoffRecord, note?: ChatNote, options?: { summary?: boolean }): void;
  sayAs(conversationId: string, botId: string | undefined, text: string, meta?: BotMessageMeta): void;
  thinking(conversation: BotConversationRecord, bot: BotRecord | undefined): Pick<BrainContext, "effort" | "provider" | "model" | "language">;
  startHandoffExecution(handoff: BotHandoffRecord, conversation: BotConversationRecord, to: BotRecord, resolved: ResolvedTarget, worktree?: ExecutionWorktree): void;
}

/** Owns durable group handoffs, their dependencies, and independent attempts. */
export class SupervisorHandoffs {
  /** Lead dispatches already summarised, by the lead message that dispatched them. */
  private readonly summarized = new Set<string>();

  constructor(
    private readonly options: HandoffOptions,
    private readonly workspace: Pick<SupervisorWorkspace, "currentWorkspace" | "isolates" | "resolveTarget" | "workspaceTarget">,
    private readonly callbacks: HandoffCallbacks,
  ) {}

  private get language(): Language | undefined {
    return this.callbacks.getLanguage();
  }

  /**
   * A lead's dispatch as parallel attempts: the same task for 2–4 members, each in a worktree of its
   * own. Only when the words the brain quotes really are in the user's latest message, so a lead
   * never decides on several attempts itself; otherwise the dispatch goes out as the brain wrote it.
   */
  async attemptRecipients(conversation: BotConversationRecord, attempts: LeadAttempts | undefined, recipients: LeadRecipient[]): Promise<{ recipients: LeadRecipient[]; notes: string[] }> {
    if (!attempts?.quote) return { recipients, notes: [] };
    const said = lastUserText(this.options.bots.messages(conversation.id, { limit: 30 }), "") ?? "";
    const squash = (text: string) => text.replace(/\s+/gu, "");
    if (!squash(said).includes(squash(attempts.quote))) {
      return { recipients, notes: [(this.language === "en" ? `Independent attempts were skipped because "${clip(attempts.quote, 200)}" does not appear in your latest message. Ask explicitly for multiple members to do the same task.` : `没有按多份尝试安排：“${clip(attempts.quote, 200)}”不在你最近的消息里。要几个人各做一份时，请直接这样说。`)] };
    }
    if (!ATTEMPT_REQUEST.test(attempts.quote)) {
      return { recipients, notes: [(this.language === "en" ? `Independent attempts were skipped because "${clip(attempts.quote, 200)}" does not ask for multiple versions. Try "have two people each do the same task."` : `没有按多份尝试安排：“${clip(attempts.quote, 200)}”不是要几个人各做一份的说法。要多份尝试时，请说“让 2 个人各做一份”这样的话。`)] };
    }
    const writers = recipients.filter((recipient) => !recipient.readOnly);
    const first = writers[0] ?? recipients[0];
    const single = (why: string) => ({ recipients: first ? [{ ...first, after: [] }] : [], notes: [(this.language === "en" ? `Independent attempts were skipped: ${why}${first ? ` This time only ${first.bot.name} is assigned.` : ""}` : `没有做多份尝试：${why}${first ? `这次只交给 ${first.bot.name}。` : ""}`)] });
    const workspace = this.workspace.currentWorkspace(conversation);
    if (conversation.linkedTargets.length || !this.workspace.isolates(conversation) || !workspace.path || !(await isGitRepository(workspace.path))) {
      return single((this.language === "en" ? "Each attempt needs its own worktree, so the group must use a writable local Git project with no linked sessions." : "每一份都要在自己的 worktree 里做，需要工作区是本机的 git 项目、可以写入，并且群里没有关联会话。"));
    }
    const count = Math.min(MAX_ATTEMPTS, Math.max(MIN_ATTEMPTS, attempts.count || writers.length));
    const picked = writers.slice(0, count);
    if (picked.length < MIN_ATTEMPTS) return single((this.language === "en" ? `At least ${MIN_ATTEMPTS} members are required. The lead assigned ${picked.length}.` : `至少要 ${MIN_ATTEMPTS} 位成员各做一份，主管只派出了 ${picked.length} 位。`));
    const notes = picked.length < count ? [(this.language === "en" ? `The request calls for ${count} attempts. The lead assigned ${picked.length} members, so ${picked.length} attempts will run.` : `要做 ${count} 份，但只派出了 ${picked.length} 位成员，就做 ${picked.length} 份。`)] : [];
    // Every attempt gets the very same task, so the comparison is fair.
    const members = picked.map((recipient) => recipient.bot.name);
    return {
      recipients: picked.map((recipient, index) => ({ bot: recipient.bot, request: first!.request, after: [], attempt: { index: index + 1, of: picked.length, members } })),
      notes,
    };
  }

  /** The latest group of parallel attempts in the conversation that all ended and that the user has not picked from yet. */
  openAttemptGroup(conversationId: string): BotHandoffRecord[] {
    const attempts = this.options.store.handoffs({ conversationId, limit: 200, newest: true }).filter((handoff) => handoff.evidence.attempt);
    const latest = attempts.at(-1);
    if (!latest || latest.evidence.attempt!.chosen || latest.evidence.attempt!.expired) return [];
    const group = attempts.filter((handoff) => handoff.evidence.attempt!.group === latest.evidence.attempt!.group)
      .sort((a, b) => a.evidence.attempt!.index - b.evidence.attempt!.index);
    return group.some((handoff) => ["waiting", "pending", "dispatched"].includes(handoff.state)) ? [] : group;
  }

  /** One attempt for the lead's brain: whose, which one, how it ended, and its branch. */
  attemptLine(handoff: BotHandoffRecord): string {
    const worktree = handoff.executionId ? this.options.store.get(handoff.executionId)?.worktree : undefined;
    return (this.language === "en" ? `- ${handoff.evidence.toBotName} (attempt ${handoff.evidence.attempt!.index} of ${handoff.evidence.attempt!.of}): ${handoffStateLabel(handoff.state, this.language)}${worktree?.branch ? `, branch ${worktree.branch}` : ""}` : `- ${handoff.evidence.toBotName}（第 ${handoff.evidence.attempt!.index}/${handoff.evidence.attempt!.of} 份）：${handoffStateLabel(handoff.state, this.language)}${worktree?.branch ? `，分支 ${worktree.branch}` : ""}`);
  }

  /**
   * The user picked one attempt (in plain words; the lead's brain names the member). The pick is
   * recorded on every attempt of the group, the picked one is reported like any worktree result
   * (merging stays with the user, B-19), and the others' worktrees are released for cleanup.
   */
  async chooseAttempt(conversation: BotConversationRecord, group: readonly BotHandoffRecord[], name: string): Promise<void> {
    const { store } = this.options;
    if (!group.length) return;
    const members = group.map((handoff) => handoff.evidence.toBotName);
    const said = (lastUserText(this.options.bots.messages(conversation.id, { limit: 30 }), "") ?? "").replace(/\s+/gu, "");
    if (!said.includes(name.replace(/\s+/gu, ""))) {
      this.callbacks.sayAs(conversation.id, undefined, (this.language === "en" ? `Your latest message does not mention "${clip(name, 60)}", so the selection was skipped. Name the member directly, for example, "use ${members[0]}'s."` : `没有记下选择：你最近的消息里没有提到“${clip(name, 60)}”。要选哪一份，请直接说成员的名字，例如“用 ${members[0]} 的”。`));
      return;
    }
    const picked = group.find((handoff) => handoff.evidence.toBotName === name);
    if (!picked) {
      this.callbacks.sayAs(conversation.id, undefined, (this.language === "en" ? `No attempt by "${clip(name, 60)}" exists in this group (${members.join(", ")}). The choice was skipped.` : `没有记下选择：这组多份尝试里没有“${clip(name, 60)}”（${members.join("、")}）。`));
      return;
    }
    if (picked.state !== "completed") {
      this.callbacks.sayAs(conversation.id, undefined, (this.language === "en" ? `${name}'s attempt is incomplete (${handoffStateLabel(picked.state, this.language)}). You can choose from ${members.filter((member) => member !== name).join(", ")}.` : `没有记下选择：${name} 的那一份没有完成（${handoffStateLabel(picked.state, this.language)}）。可以选 ${members.filter((member) => member !== name).join("、")} 的。`));
      return;
    }
    for (const handoff of group) {
      store.updateHandoff(handoff.id, [handoff.state], { state: handoff.state, evidence: { ...handoff.evidence, attempt: { ...handoff.evidence.attempt!, chosen: name } } });
    }
    const released: string[] = [];
    for (const handoff of group.filter((candidate) => candidate !== picked)) {
      const execution = handoff.executionId ? store.get(handoff.executionId) : undefined;
      if (!execution?.worktree?.path) continue;
      store.update(execution.id, { worktree: { ...execution.worktree, released: true } });
      released.push((this.language === "en" ? `${handoff.evidence.toBotName}: \`${execution.worktree.path}\`` : `${handoff.evidence.toBotName}：\`${execution.worktree.path}\``));
    }
    const chosen = picked.executionId ? store.get(picked.executionId)?.worktree : undefined;
    const summary = chosen ? await worktreeSummary(chosen, this.language).catch(() => "") : "";
    this.callbacks.sayAs(conversation.id, undefined, [
      (this.language === "en" ? `Selected ${name}'s attempt.` : `已选用 ${name} 的那一份。`),
      summary,
      released.length ? (this.language === "en" ? `The other attempts are closed. To clean their worktrees while keeping the branches, open Execution Settings → Worktree Cleanup: ${released.join("; ")}.` : `没有选中的几份不再使用，worktree 可以在“推进设置 → 可清理的 worktree”里清理（分支会保留）：${released.join("；")}。`) : "",
    ].filter(Boolean).join("\n\n"));
  }

  /**
   * A finished group the user has not picked from stops being offered after a day, or after a few of
   * the user's messages that did not pick. Its worktrees go to the cleanup list (branches are kept).
   */
  expireUnpickedAttempts(conversation: BotConversationRecord, group: readonly BotHandoffRecord[]): void {
    const { store } = this.options;
    if (!group.length) return;
    const finishedAt = Math.max(...group.map((handoff) => Date.parse(handoff.updatedAt)));
    const since = this.options.bots.messages(conversation.id, { limit: 50 })
      .filter((message) => message.sender === "me" && Date.parse(message.createdAt) > finishedAt).length;
    if (this.callbacks.now() - finishedAt < ATTEMPT_PICK_MS && since < ATTEMPT_PICK_MESSAGES) return;
    const released: string[] = [];
    for (const handoff of group) {
      store.updateHandoff(handoff.id, [handoff.state], { state: handoff.state, evidence: { ...handoff.evidence, attempt: { ...handoff.evidence.attempt!, expired: true } } });
      const execution = handoff.executionId ? store.get(handoff.executionId) : undefined;
      if (!execution?.worktree?.path || execution.worktree.released) continue;
      store.update(execution.id, { worktree: { ...execution.worktree, released: true } });
      released.push((this.language === "en" ? `${handoff.evidence.toBotName}: \`${execution.worktree.path}\`` : `${handoff.evidence.toBotName}：\`${execution.worktree.path}\``));
    }
    this.callbacks.sayAs(conversation.id, undefined, [
      (this.language === "en" ? "The previous set of attempts expired without a selection." : "上一组多份尝试你没有选用，主管不再提它。"),
      released.length ? (this.language === "en" ? `To clean these worktrees while keeping the branches, open Execution Settings → Worktree Cleanup: ${released.join("; ")}.` : `这几份的 worktree 可以在“推进设置 → 可清理的 worktree”里清理（分支会保留）：${released.join("；")}。`) : "",
    ].filter(Boolean).join(""));
  }

  /** Completes the incoming handoff and dispatches any explicitly addressed follow-up work. */
  afterBotReply(input: { conversationId: string; botId: string; message?: BotMessageRecord; execution?: StoredExecution; parent?: BotHandoffRecord;
    /** Explicit dispatch (a lead's structured reply); when given, the reply's @ text is not read. */
    recipients?: Array<Omit<LeadRecipient, "after"> & { after?: string[] }> }): void {
    const { bots, store } = this.options;
    const parent = input.parent ?? (input.execution ? store.handoffForExecution(input.execution.id) : undefined);
    if (parent) this.completeHandoff(parent, input.message?.text);
    const conversation = bots.getConversation(input.conversationId);
    if (!input.message || !conversation || conversation.kind !== "group") return;
    // A reply the room's Stop caught mid-way is shown, but starts nothing.
    if (this.callbacks.replyHalted(input.conversationId, input.botId)) return;
    const members = conversation.memberIds.map((id) => bots.getBot(id)).filter((bot): bot is BotRecord => Boolean(bot));
    const from = members.find((bot) => bot.id === input.botId);
    if (!from) return;
    if (input.recipients?.length && (conversation.leadBotId !== from.id || !leadMayDispatch(conversation.leadLevel))) return;
    const explicit = input.recipients?.filter((recipient) => recipient.bot.id !== from.id && members.some((bot) => bot.id === recipient.bot.id));
    const mentioned = explicit ? explicit.map((recipient) => recipient.bot) : mentionedBots(authoredText(input.message.text), members).filter((bot) => bot.id !== from.id);
    if (!mentioned.length) return;
    const fanout = explicit ? MAX_LEAD_DISPATCH : MAX_HANDOFF_FANOUT;
    const chainId = parent?.chainId ?? input.message.id;
    const hop = (parent?.hop ?? 0) + 1;
    const visited = [...new Set([...(parent?.visited ?? []), from.id])];
    const created: BotHandoffRecord[] = [];
    const byBot = new Map<string, BotHandoffRecord>();
    const userRequest = parent?.evidence.userRequest ?? lastUserText(bots.messages(conversation.id, { limit: 30 }), input.message.id);
    store.transaction(() => {
      let budget = MAX_HANDOFFS_PER_CHAIN - store.handoffs({ chainId, states: ["waiting", "pending", "dispatched", "completed"], limit: 1_000 }).length;
      mentioned.forEach((to, index) => {
        const dependsOn = (explicit?.find((recipient) => recipient.bot.id === to.id)?.after ?? []).map((id) => byBot.get(id)).filter((handoff): handoff is BotHandoffRecord => Boolean(handoff));
        const unmet = dependsOn.find((handoff) => ["skipped", "loop_blocked", "failed"].includes(handoff.state));
        const blocked = unmet ? { state: "failed" as const, reason: (this.language === "en" ? `A dependency did not finish (${unmet.evidence.toBotName}: ${unmet.reason ?? unmet.state}).` : `前置任务没有完成（${unmet.evidence.toBotName}：${unmet.reason ?? unmet.state}）`) }
          : visited.includes(to.id)
          ? { state: "loop_blocked" as const, reason: (this.language === "en" ? `${to.name} has already participated in this handoff chain.` : `${to.name} 已经参与过这条接力链，避免循环`) }
          : hop > MAX_HANDOFF_HOPS ? { state: "skipped" as const, reason: (this.language === "en" ? `The handoff limit of ${MAX_HANDOFF_HOPS} hops was reached.` : `超过接力跳数上限（${MAX_HANDOFF_HOPS} 跳）`) }
            : index >= fanout ? { state: "skipped" as const, reason: (this.language === "en" ? `One reply can hand off to at most ${fanout} bots.` : `一条回复最多同时接力 ${fanout} 个 Bot`) }
              : budget <= 0 ? { state: "skipped" as const, reason: (this.language === "en" ? `This handoff chain reached its limit of ${MAX_HANDOFFS_PER_CHAIN} handoffs.` : `这条接力链已达到 ${MAX_HANDOFFS_PER_CHAIN} 次上限`) }
                // Connectors: the receiving Bot's Who can ask may take no work from other Bots.
                : this.options.mayAskBot?.(to.id, from.id) === false ? { state: "skipped" as const, reason: (this.language === "en" ? `${to.name} does not accept assignments from other bots.` : `${to.name} 的「谁可以叫它」不接受其他 Bot 派活`) }
                  : undefined;
        const recipient = explicit?.find((candidate) => candidate.bot.id === to.id);
        const evidence = {
          ...this.handoffEvidence(from, to, input.message!.text, input.execution, recipient?.request), ...(userRequest ? { userRequest } : {}), ...(recipient?.readOnly ? { readOnly: true } : {}),
          ...(recipient?.attempt ? { attempt: { group: input.message!.id, ...recipient.attempt } } : {}),
        };
        const waiting = !blocked && dependsOn.length > 0;
        const { handoff, created: isNew } = store.insertHandoff({
          conversationId: conversation.id, chainId, hop, visited, fromBotId: from.id, toBotId: to.id,
          sourceMessageId: input.message!.id, ...(input.execution ? { sourceExecutionId: input.execution.id } : {}),
          evidence, state: blocked?.state ?? (waiting ? "waiting" : "pending"), ...(blocked ? { reason: blocked.reason } : {}),
          ...(waiting ? { dependsOn: dependsOn.map((dependency) => dependency.id) } : {}),
        });
        byBot.set(to.id, handoff);
        if (!isNew) return;
        if (blocked) {
          this.announceHandoff(handoff, blocked.state === "loop_blocked"
            ? (this.language === "en" ? `Handoff blocked due to a loop: ${from.name} → ${to.name}. ${blocked.reason}` : `接力已阻止（循环）：${from.name} → ${to.name}。${blocked.reason}。`)
            : blocked.state === "failed" ? (this.language === "en" ? `Handoff did not start: ${from.name} → ${to.name}. ${blocked.reason}` : `接力没有开始：${from.name} → ${to.name}。${blocked.reason}。`)
              : (this.language === "en" ? `Handoff skipped: ${from.name} → ${to.name}. ${blocked.reason}` : `接力已跳过：${from.name} → ${to.name}。${blocked.reason}。`));
          return;
        }
        budget -= 1;
        if (waiting) {
          this.announceHandoff(handoff, (this.language === "en" ? `Handoff waiting: ${to.name} starts after ${dependsOn.map((dependency) => dependency.evidence.toBotName).join(", ")} finishes.` : `接力等待：${dependsOn.map((dependency) => dependency.evidence.toBotName).join("、")} 完成后，${to.name} 再开始。`));
          return;
        }
        created.push(handoff);
      });
    });
    for (const handoff of created) this.dispatchHandoff(handoff);
  }

  private handoffEvidence(from: BotRecord, to: BotRecord, text: string, execution?: StoredExecution, task?: string): BotHandoffEvidence {
    const request = task ?? authoredText(text).split("\n").filter((line) => line.includes(`@${to.name}`)).join("\n").trim();
    const items = execution?.workItems?.map((item) => ({ title: item.title, state: item.state, ...(item.outcome ? { outcome: item.outcome } : {}), ...(item.result ? { result: clip(item.result, 1_000) } : {}) }));
    return {
      fromBotName: from.name,
      toBotName: to.name,
      request: clip(request || text, 2_000),
      result: clip(text, HANDOFF_RESULT_LIMIT),
      ...(execution ? {
        target: execution.target,
        ...(execution.agent ? { provider: execution.agent } : {}),
        ...(execution.nativeSessionId ? { nativeSessionId: execution.nativeSessionId } : {}),
        sessionIsolation: execution.transport === "native" ? "independent" as const : "shared_legacy" as const,
      } : {}),
      ...(items?.length ? { workItems: items } : {}),
      ...(execution?.verification ? { verification: { passed: execution.verification.passed, checks: execution.verification.checks.map((check) => ({ command: check.command, exitCode: check.exitCode })) } } : {}),
    };
  }

  /**
   * Starts one pending handoff exactly once. With an Agent session linked to the group, the
   * recipient gets a chat execution in its own session (native) or, visibly, the shared legacy
   * pane; otherwise it answers as a chat reply.
   */
  private dispatchHandoff(handoff: BotHandoffRecord): void {
    const { bots, store } = this.options;
    const conversation = bots.getConversation(handoff.conversationId);
    const to = bots.getBot(handoff.toBotId);
    if (!conversation || !to || !conversation.memberIds.includes(to.id)) {
      this.failHandoff(handoff, (this.language === "en" ? "The receiving bot is no longer in this group." : "接收的 Bot 已不在这个群聊中"));
      return;
    }
    // Connectors: checked again as it starts (a held, waiting or resumed handoff), since Who can ask may have changed.
    if (!this.handoffAllowed(handoff, to)) return;
    const target = handoffTarget(conversation);
    // Legacy tmux cannot enforce per-task read-only; route read-only handoffs to a native backend when available.
    if ((!target || (handoff.evidence.readOnly === true && target.transport !== "native")) && this.options.agentBackends) {
      // No linked session (or read-only task cannot safely use legacy tmux): Moshi starts the recipient's own Agent in the workspace.
      this.callbacks.run(`handoff:${handoff.id}`, () => this.dispatchToWorkspace(handoff, conversation, to));
      return;
    }
    if (!target) {
      if (!store.updateHandoff(handoff.id, ["pending"], { state: "dispatched" })) return;
      this.announceHandoff({ ...handoff, state: "dispatched" }, (this.language === "en" ? `Handoff: ${handoff.evidence.fromBotName} → ${to.name} (hop ${handoff.hop})` : `接力：${handoff.evidence.fromBotName} → ${to.name}（第 ${handoff.hop} 跳）`));
      this.callbacks.chatAs(conversation.id, to, to.id === conversation.leadBotId, { ...handoff, state: "dispatched" });
      return;
    }
    let resolved: ResolvedTarget;
    try {
      resolved = this.workspace.resolveTarget(target);
    } catch (error) {
      this.failHandoff(handoff, errorText(error));
      return;
    }
    this.callbacks.startHandoffExecution(handoff, conversation, to, resolved);
  }

  private async dispatchToWorkspace(handoff: BotHandoffRecord, conversation: BotConversationRecord, to: BotRecord): Promise<void> {
    const placed = await this.workspace.workspaceTarget(conversation, to, { readOnly: handoff.evidence.readOnly === true });
    const current = this.options.store.handoff(handoff.id);
    if (current?.state !== "pending") return;
    // Connectors: once more right before work starts, after the workspace was prepared.
    if (!this.handoffAllowed(current, to)) return;
    if ("blocked" in placed) {
      // Kept pending: once the workspace or an Agent is ready, "继续派活" starts it with the same task.
      const reason = (this.language === "en" ? `${HELD_PREFIX_EN}: ${placed.blocked}` : `${HELD_PREFIX}：${placed.blocked}`);
      const held = this.options.store.updateHandoff(current.id, ["pending"], { state: "pending", reason });
      if (held) this.announceHandoff(held, (this.language === "en" ? `Handoff paused: ${held.evidence.fromBotName} → ${to.name}. ${reason}. Resolve this and select Resume Dispatch.` : `接力暂停：${held.evidence.fromBotName} → ${to.name}。${reason}。解决后点“继续派活”。`), { held: true });
      return;
    }
    if (placed.note) this.callbacks.sayAs(conversation.id, undefined, placed.note);
    let resolved: ResolvedTarget;
    try {
      resolved = this.workspace.resolveTarget(placed.target);
    } catch (error) {
      this.failHandoff(current, errorText(error));
      return;
    }
    this.callbacks.startHandoffExecution(current, conversation, to, resolved, placed.worktree);
  }

  /**
   * Connectors: why a handoff's execution may not start now (its Bot's Who can ask takes no work from
   * other Bots), or null. Finishing the execution as failed fails its handoff too.
   */
  handoffDenial(execution: StoredExecution): string | null {
    const handoff = this.options.store.handoffForExecution(execution.id);
    if (!handoff || this.options.mayAskBot?.(execution.botId, handoff.fromBotId) !== false) return null;
    return (this.language === "en" ? `${this.options.bots.getBot(execution.botId)?.name ?? "Bot"} does not accept assignments from other bots.` : `${this.options.bots.getBot(execution.botId)?.name ?? "Bot"} 的「谁可以叫它」不接受其他 Bot 派活`);
  }

  /** Connectors: false, with the handoff failed, when the receiver's Who can ask takes no work from other Bots now. */
  handoffAllowed(handoff: BotHandoffRecord, to: BotRecord): boolean {
    if (this.options.mayAskBot?.(to.id, handoff.fromBotId) !== false) return true;
    this.failHandoff(handoff, (this.language === "en" ? `${to.name} does not accept assignments from other bots.` : `${to.name} 的「谁可以叫它」不接受其他 Bot 派活`));
    return false;
  }

  /** Handoffs held for lack of a workspace or Agent, started again (all conversations when none is given). Returns how many. */
  retryHeldHandoffs(conversationId?: string): number {
    const rootId = conversationId
      ? (this.options.bots.getConversation(conversationId)?.parentId ?? conversationId)
      : undefined;
    const conversationIds = rootId
      ? [rootId, ...this.options.bots.threads(rootId).map((thread) => thread.id)]
      : undefined;
    const held = conversationIds
      ? conversationIds.flatMap((id) => this.options.store.handoffs({ conversationId: id, states: ["pending"], limit: 200 }))
        .filter((handoff) => (handoff.reason?.startsWith(HELD_PREFIX) || handoff.reason?.startsWith(HELD_PREFIX_EN)))
      : this.options.store.handoffs({ states: ["pending"], limit: 200 })
        .filter((handoff) => (handoff.reason?.startsWith(HELD_PREFIX) || handoff.reason?.startsWith(HELD_PREFIX_EN)));
    for (const handoff of held) this.dispatchHandoff(handoff);
    return held.length;
  }

  failHandoff(handoff: BotHandoffRecord, reason: string): void {
    const failed = this.options.store.updateHandoff(handoff.id, ["waiting", "pending", "dispatched"], { state: "failed", reason: clip(reason, 1_000) });
    if (!failed) return;
    this.announceHandoff(failed, (this.language === "en" ? `Handoff failed: ${handoff.evidence.fromBotName} → ${handoff.evidence.toBotName}. ${clip(reason, 300)}` : `接力失败：${handoff.evidence.fromBotName} → ${handoff.evidence.toBotName}。${clip(reason, 300)}`));
    this.releaseWaiting(failed);
    this.summarizeIfDone(failed);
  }

  /** Marks a running handoff done, keeps what the recipient produced, and starts entries that waited for it. */
  completeHandoff(handoff: BotHandoffRecord, result?: string): void {
    const completed = this.options.store.updateHandoff(handoff.id, ["dispatched"], { state: "completed", ...(result?.trim() ? { result: clip(result.trim(), HANDOFF_RESULT_LIMIT) } : {}) });
    if (completed) {
      if (this.language === "en") this.postEnglishPeerAnswer(completed);
      else postPeerAnswer(this.options.bots, completed);
      this.releaseWaiting(completed);
      this.summarizeIfDone(completed);
    }
  }

  private postEnglishPeerAnswer(handoff: BotHandoffRecord): void {
    const { bots } = this.options;
    if (bots.getConversation(handoff.conversationId)?.kind !== "group" || !bots.findMessage(handoff.sourceMessageId)) return;
    const { toBotName, fromBotName, request } = handoff.evidence;
    const answerer = bots.getBot(handoff.toBotId)?.name ?? toBotName;
    const asker = bots.getBot(handoff.fromBotId)?.name ?? fromBotName;
    const answer = replyExcerpt(handoff.result ?? "");
    bots.appendMessage({
      conversationId: handoff.conversationId, sender: "system", clientMessageId: `peer-answer:${handoff.id}`,
      text: answer ? `${answerer} answered ${asker}: ${answer}` : `${answerer} completed ${asker}'s request: ${replyExcerpt(request) || "(No description)"}`,
      meta: { kind: "peer_answer", handoffId: handoff.id, answererBotId: handoff.toBotId, askerBotId: handoff.fromBotId, requestMessageId: handoff.sourceMessageId },
    });
  }

  /** Asks the lead to report each member's result once the dispatch has finished. */
  private summarizeIfDone(finished: BotHandoffRecord): void {
    const { bots, store } = this.options;
    const conversation = bots.getConversation(finished.conversationId);
    if (!conversation || conversation.kind !== "group" || finished.fromBotId !== conversation.leadBotId) return;
    const lead = bots.getBot(finished.fromBotId);
    if (!lead || this.summarized.has(finished.sourceMessageId)) return;
    const dispatch = store.handoffs({ sourceMessageId: finished.sourceMessageId }).filter((handoff) => handoff.fromBotId === lead.id);
    if (dispatch.some((handoff) => ["waiting", "pending", "dispatched"].includes(handoff.state))) return;
    this.summarized.add(finished.sourceMessageId);
    if (dispatch.some((handoff) => handoff.evidence.attempt)) {
      this.callbacks.run(`attempts:${finished.sourceMessageId}`, () => this.compareAttempts(conversation, lead, dispatch));
      return;
    }
    // Each result gets an equal share of the budget, so a long one is read whole when the others are short.
    const share = Math.max(4_000, Math.floor(SUMMARY_RESULT_BUDGET / Math.max(1, dispatch.length)));
    const results = dispatch.map((handoff) => (this.language === "en" ? `[${handoff.evidence.toBotName}] ${handoffStateLabel(handoff.state, this.language)}\nTask: ${clip(handoff.evidence.request, 600)}\nResult: ${clip(handoff.result ?? handoff.reason ?? "(No result recorded)", share)}` : `【${handoff.evidence.toBotName}】${handoffStateLabel(handoff.state, this.language)}\n任务：${clip(handoff.evidence.request, 600)}\n结果：${clip(handoff.result ?? handoff.reason ?? "（没有留下结果）", share)}`)).join("\n\n");
    this.callbacks.chatAs(conversation.id, lead, true, undefined, {
      from: (this.language === "en" ? "Moshi (all dispatched tasks have finished)" : "Moshi（你派出的任务都结束了）"),
      text: (this.language === "en" ? `${results}\n\nGive the user a short summary. Report the conclusion for each task, which findings have evidence or still lack independent verification, and any gaps or next steps. Do not dispatch new work this turn.` : `${results}\n\n请给用户写一份简短汇总：每个任务的结论；哪些有依据、哪些只有一个来源还没人核对；还缺什么、建议的下一步。这次只汇总，不要派活。`),
    }, { summary: true });
  }

  /**
   * All attempts of one task ended: each attempt's changes are committed on its own branch, and the
   * lead compares them (result, what changed, how it was checked, risks) and recommends one. The
   * user picks in plain words; the comparison never dispatches.
   */
  private async compareAttempts(conversation: BotConversationRecord, lead: BotRecord, attempts: readonly BotHandoffRecord[]): Promise<void> {
    const { store } = this.options;
    const share = Math.max(4_000, Math.floor(SUMMARY_RESULT_BUDGET / Math.max(1, attempts.length)));
    const diffShare = Math.max(3_000, Math.floor(ATTEMPT_DIFF_BUDGET / Math.max(1, attempts.length)));
    const parts: string[] = [];
    for (const handoff of [...attempts].sort((a, b) => (a.evidence.attempt?.index ?? 0) - (b.evidence.attempt?.index ?? 0))) {
      const name = handoff.evidence.toBotName;
      const worktree = handoff.executionId ? store.get(handoff.executionId)?.worktree : undefined;
      let committed = "";
      if (worktree?.path) {
        committed = await commitAttempt(worktree, (this.language === "en" ? `Moshi: ${name}'s attempt (${handoff.evidence.attempt?.index ?? 1} of ${handoff.evidence.attempt?.of ?? attempts.length})` : `Moshi：${name} 的尝试（第 ${handoff.evidence.attempt?.index ?? 1}/${handoff.evidence.attempt?.of ?? attempts.length} 份）`), this.language)
          .then((commit) => commit ? (this.language === "en" ? `Moshi committed the changes to this attempt's branch (${commit.slice(0, 7)}).` : `Moshi 已把改动提交到这份尝试的分支（${commit.slice(0, 7)}）。`) : "", (error: unknown) => {
            // Without its commit this attempt has no result of its own to pick.
            const reason = (this.language === "en" ? `Could not commit the changes: ${errorText(error)}` : `没能提交改动：${errorText(error)}`);
            store.updateHandoff(handoff.id, [handoff.state], { state: "failed", reason });
            return (this.language === "en" ? `${reason}. This attempt failed and cannot be selected.` : `${reason}。这一份算作失败，不能选用。`);
          });
      }
      const [summary, diff] = worktree ? await Promise.all([worktreeSummary(worktree, this.language).catch(() => ""), worktreeDiff(worktree, diffShare, this.language).catch(() => "")]) : ["", ""];
      parts.push([
        (this.language === "en" ? `[${name}, attempt ${handoff.evidence.attempt?.index ?? "?"}] ${handoffStateLabel(handoff.state, this.language)}` : `【${name}，第 ${handoff.evidence.attempt?.index ?? "?"} 份】${handoffStateLabel(handoff.state, this.language)}`),
        (this.language === "en" ? `Result: ${clip(handoff.result ?? handoff.reason ?? "(No result recorded)", share)}` : `结果：${clip(handoff.result ?? handoff.reason ?? "（没有留下结果）", share)}`),
        committed,
        summary || (this.language === "en" ? "(No isolated worktree was recorded)" : "（没有独立 worktree 的记录）"),
        diff.trim() ? (this.language === "en" ? `Diff:\n\`\`\`diff\n${diff.trimEnd()}\n\`\`\`` : `diff：\n\`\`\`diff\n${diff.trimEnd()}\n\`\`\``) : "",
      ].filter(Boolean).join("\n"));
    }
    this.callbacks.chatAs(conversation.id, lead, true, undefined, {
      from: (this.language === "en" ? "Moshi (all independent attempts have finished)" : "Moshi（多份尝试都结束了）"),
      text: (this.language === "en" ? `${parts.join("\n\n")}\n\nThe user's independent attempts are now complete. Compare each approach, files changed, verification commands and results, risks, and drawbacks. Say when an attempt lacks verification. Recommend one and explain why. Ask the user to choose in one sentence, such as "use ${attempts[0]?.evidence.toBotName ?? "Alex"}'s." Do not dispatch new work.` : `${parts.join("\n\n")}\n\n用户要求同一个任务由几位成员各做一份，现在都结束了。请给用户写一份对比：每一份做了什么、改了哪些地方、怎么验证的（跑了什么、结果如何；没有验证要直说）、风险和缺点；然后给出你推荐哪一份和理由。最后请用户用一句话告诉你选用哪一份（例如“用 ${attempts[0]?.evidence.toBotName ?? "某某"} 的”）。这次只对比，不要派活。`),
    }, { summary: true });
  }

  /** Re-checks the waiting entries of `finished`'s dispatch. */
  private releaseWaiting(finished: BotHandoffRecord): void {
    for (const waiting of this.options.store.handoffs({ sourceMessageId: finished.sourceMessageId, states: ["waiting"] })) {
      if (waiting.dependsOn?.includes(finished.id)) this.checkWaiting(waiting);
    }
  }

  /**
   * Starts a waiting handoff once everything it depends on completed, with their results added to
   * its evidence; ends it when one of them did not complete. Otherwise it keeps waiting.
   */
  private checkWaiting(waiting: BotHandoffRecord): void {
    const { store } = this.options;
    const dependencies = (waiting.dependsOn ?? []).map((id) => store.handoff(id));
    const unmet = dependencies.find((dependency) => !dependency || ["failed", "skipped", "loop_blocked"].includes(dependency.state));
    if (unmet !== undefined || dependencies.some((dependency) => !dependency)) {
      this.failHandoff(waiting, (this.language === "en" ? `A dependency did not finish (${unmet ? `${unmet.evidence.toBotName}: ${unmet.reason ?? unmet.state}` : "The dependency handoff record is missing."}).` : `前置任务没有完成（${unmet ? `${unmet.evidence.toBotName}：${unmet.reason ?? unmet.state}` : "前置接力记录不存在"}）`));
      return;
    }
    if (!dependencies.every((dependency) => dependency!.state === "completed")) return;
    this.callbacks.run(`waiting:${waiting.id}`, () => this.judgeAndStart(waiting, dependencies as BotHandoffRecord[]));
  }

  /**
   * Replying is not the same as doing the task: the lead's brain judges each earlier result first.
   * A result judged not done ends the waiting handoff; a brain failure lets it start, as before.
   */
  private async judgeAndStart(waiting: BotHandoffRecord, dependencies: BotHandoffRecord[]): Promise<void> {
    const { bots, brain, store } = this.options;
    const conversation = bots.getConversation(waiting.conversationId);
    if (!conversation || store.handoff(waiting.id)?.state !== "waiting") return;
    if (conversation.kind === "group" && (!conversation.leadBotId || !leadMayDispatch(conversation.leadLevel))) {
      this.failHandoff(waiting, (this.language === "en" ? "The lead was removed or changed to read-only access. The next handoff did not start." : "群主管已取消或权限已降为只读，未自动启动后续接力"));
      return;
    }
    const lead = (conversation.kind === "group" && conversation.leadBotId ? bots.getBot(conversation.leadBotId) : undefined)
      ?? bots.getBot(waiting.fromBotId);
    const leadStillAuthorized = (): boolean => {
      const latestConv = bots.getConversation(waiting.conversationId);
      return !(latestConv?.kind === "group" && (!latestConv.leadBotId || latestConv.leadBotId !== lead?.id || !leadMayDispatch(latestConv.leadLevel)));
    };
    try {
      for (const dependency of dependencies) {
        const judgement = await brain.judgeResult({
          botName: lead?.name ?? waiting.evidence.fromBotName, responsibility: (this.language === "en" ? `Group lead. ${lead?.responsibility ?? ""}` : `群聊主管。${lead?.responsibility ?? ""}`),
          member: dependency.evidence.toBotName, task: dependency.evidence.request, result: dependency.result ?? (this.language === "en" ? "(No result recorded)" : "（没有留下结果）"),
          ...this.callbacks.thinking(conversation, lead),
        });
        // Re-check lead authorization BEFORE honoring either a negative or positive judgement.
        if (!leadStillAuthorized()) {
          this.failHandoff(waiting, (this.language === "en" ? "The lead changed or lost write access. The next handoff did not start." : "群主管已变更或权限已降为只读，未自动启动后续接力"));
          return;
        }
        if (!judgement.done) {
          this.failHandoff(waiting, (this.language === "en" ? `The lead found that the dependency was incomplete (${dependency.evidence.toBotName}: ${judgement.reason || "No explanation"}).` : `主管判断前置任务没有完成（${dependency.evidence.toBotName}：${judgement.reason || "没有说明"}）`));
          return;
        }
      }
    } catch (error) {
      if (!leadStillAuthorized()) {
        this.failHandoff(waiting, (this.language === "en" ? "The lead changed or lost write access. The next handoff did not start." : "群主管已变更或权限已降为只读，未自动启动后续接力"));
        return;
      }
      this.callbacks.sayAs(waiting.conversationId, undefined, (this.language === "en" ? `Could not determine whether the dependency finished (${errorText(error)}). ${waiting.evidence.toBotName} will start as planned.` : `没能判断前置任务是否完成（${errorText(error)}），${waiting.evidence.toBotName} 照常开始。`));
    }
    if (!leadStillAuthorized()) {
      this.failHandoff(waiting, (this.language === "en" ? "The lead changed or lost write access. The next handoff did not start." : "群主管已变更或权限已降为只读，未自动启动后续接力"));
      return;
    }
    const evidence = {
      ...waiting.evidence,
      dependencies: dependencies.map((dependency) => ({
        botName: dependency.evidence.toBotName, task: clip(dependency.evidence.request, 1_000), result: clip(dependency.result ?? (this.language === "en" ? "(No result recorded)" : "（没有留下结果）"), 6_000),
      })),
    };
    const pending = store.updateHandoff(waiting.id, ["waiting"], { state: "pending", evidence });
    if (pending) this.dispatchHandoff(pending);
  }

  /** The group's blackboard: the latest tasks handed to members, from the handoff records. */
  board(conversationId: string): GroupBoardEntry[] {
    const { store } = this.options;
    return store.handoffs({ conversationId, limit: 12, newest: true }).map((handoff) => {
      const outcome = handoff.state === "completed" ? handoff.result : handoff.reason;
      const waitingFor = handoff.state === "waiting" ? (handoff.dependsOn ?? []).map((id) => store.handoff(id)?.evidence.toBotName ?? "?") : [];
      return {
        handoffId: handoff.id, member: handoff.evidence.toBotName, task: clip(handoff.evidence.request, 2_000), state: handoff.state,
        ...(outcome ? { outcome: clip(outcome, 2_000) } : {}), ...(waitingFor.length ? { waitingFor } : {}), updatedAt: handoff.updatedAt,
      };
    });
  }

  /** The blackboard as prompt lines for a brain. */
  boardLines(conversationId: string): string[] {
    return this.board(conversationId).map((entry) =>
      (this.language === "en" ? `- ${entry.member} [${handoffStateLabel(entry.state, this.language)}${entry.waitingFor ? `, waiting for ${entry.waitingFor.join(", ")}` : ""}] ${clip(oneLine(entry.task), 160)}${entry.outcome ? ` → ${clip(oneLine(entry.outcome), 240)}` : ""}` : `- ${entry.member}【${handoffStateLabel(entry.state, this.language)}${entry.waitingFor ? `，等 ${entry.waitingFor.join("、")}` : ""}】${clip(oneLine(entry.task), 160)}${entry.outcome ? ` → ${clip(oneLine(entry.outcome), 240)}` : ""}`));
  }

  announceHandoff(handoff: BotHandoffRecord, text: string, options: { held?: boolean } = {}): void {
    this.callbacks.sayAs(handoff.conversationId, undefined, text, {
      kind: "handoff", handoffId: handoff.id, state: handoff.state, fromBotId: handoff.fromBotId, toBotId: handoff.toBotId, hop: handoff.hop,
      ...(handoff.executionId ? { executionId: handoff.executionId } : {}),
      ...(options.held ? { held: true } : {}),
    });
    if (handoff.sourceExecutionId && this.options.store.get(handoff.sourceExecutionId)) {
      const source = this.options.store.get(handoff.sourceExecutionId)!;
      this.options.store.appendRuntimeEvent({
        id: `${source.id}:handoff:${handoff.id}:${handoff.state}`,
        executionId: source.id, source: source.transport === "native" ? source.agent ?? "codex" : "tmux", type: "handoff",
        title: text.split(this.language === "en" ? ". " : "。")[0], ...(handoff.reason ? { detail: handoff.reason } : {}),
        data: { handoffId: handoff.id, toBotId: handoff.toBotId, hop: handoff.hop, state: handoff.state },
      });
    }
  }

  /**
   * After a restart: a handoff persisted but not started is started now; a chat-reply handoff cut
   * off mid-reply is reported as failed instead of being repeated. Handoffs that already created an
   * execution continue through that execution.
   */
  resumeHandoffs(): void {
    const { store } = this.options;
    for (const handoff of store.handoffs({ states: ["waiting", "pending", "dispatched"], limit: 1_000 })) {
      if (handoff.state === "waiting") {
        const current = store.handoff(handoff.id);
        if (current?.state === "waiting") this.checkWaiting(current);
        continue;
      }
      if (handoff.state === "pending") {
        this.dispatchHandoff(handoff);
        continue;
      }
      if (!handoff.executionId) {
        this.failHandoff(handoff, (this.language === "en" ? "Moshi restarted during this handoff reply. Mention the bot again if you still need a reply." : "Moshi 重启时这次接力回复被中断，没有重复发送；需要时请再 @ 一次"));
        continue;
      }
      const execution = store.get(handoff.executionId);
      if (execution?.state === "done") this.completeHandoff(handoff, execution.lastReply);
      else if (!execution || !isActiveExecution(execution)) this.failHandoff(handoff, execution?.failure ?? (this.language === "en" ? "The handoff did not finish." : "接力执行没有完成"));
    }
  }
}

/** The Agent target a handoff runs on: a native target first (independent sessions), else a legacy pane. */
function handoffTarget(conversation: BotConversationRecord): TakeoverTarget | undefined {
  return conversation.linkedTargets.find((target) => target.transport === "native") ?? conversation.linkedTargets[0];
}

function handoffStateLabel(state: BotHandoffState, language?: Language): string {
  if (language !== "en") return handoffStateLabels[state];
  return {
    waiting: "Waiting for dependencies", pending: "Pending", dispatched: "In progress", completed: "Completed",
    skipped: "Skipped", loop_blocked: "Blocked", failed: "Failed",
  }[state];
}
