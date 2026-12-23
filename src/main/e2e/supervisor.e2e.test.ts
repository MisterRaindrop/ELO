import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../../shared/contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import { TmuxAgentTerminal } from "../sessions/TmuxAgentTerminal";
import { CodexBrain } from "../executions/BotBrain";
import { BotSupervisor } from "../executions/BotSupervisor";
import { ExecutionStore } from "../executions/ExecutionStore";
import { RemoteHostCheckRunner } from "../executions/HostCheckRunner";
import { HookStateService } from "../hooks";
import { e2eHost, e2eTarget, KeySshRunner } from "./ssh-test-runner";

/**
 * Opt-in end-to-end run against real Agents in tmux, with the local Codex as
 * the Bot's brain. The test plays the user: it confirms plans, approves
 * permission requests (never hard-floor ones), and answers questions.
 *
 * One task:
 *   MOSHI_E2E_SSH=root@host MOSHI_E2E_KEY=key MOSHI_E2E_SESSION=<tmux session> \
 *   MOSHI_E2E_GOAL="..." npx vitest run src/main/e2e/supervisor --reporter=verbose
 * Several tasks (tasks on the same session must run one after another):
 *   MOSHI_E2E_TASKS='[{"session":"a","goal":"..."},{"session":"b","goal":"..."}]'
 * MOSHI_E2E_GROUP=1 runs them in a group whose Auto lead dispatches the work.
 */
interface PlannedTask {
  session: string;
  goal: string;
}

const defaultGoal = "在 /root/moshi-e2e-work 目录下创建 hello.py，运行它会打印 hello moshi。验收命令：python3 /root/moshi-e2e-work/hello.py | grep -q 'hello moshi'";
const planned: PlannedTask[] = process.env.MOSHI_E2E_TASKS
  ? JSON.parse(process.env.MOSHI_E2E_TASKS) as PlannedTask[]
  : process.env.MOSHI_E2E_SESSION ? [{ session: process.env.MOSHI_E2E_SESSION, goal: process.env.MOSHI_E2E_GOAL ?? defaultGoal }] : [];

describe.skipIf(!e2eTarget || planned.length === 0)("Bot supervisor against real Agents", () => {
  it("takes over, plans, drives, and verifies", async () => {
    const core = new CoreDatabase(process.env.MOSHI_E2E_DB ?? ":memory:");
    const bots = new BotRepository(core);
    bots.initialize(null);
    const store = new ExecutionStore(core);
    const runner = new KeySshRunner();
    const sessions = new Map<string, SessionRecord>(planned.map(({ session }) => [`e2e-${session}`, {
      id: `e2e-${session}`, provider: "tmux", hostId: e2eHost.id, remoteSessionId: session, runtimeState: "idle",
    }]));
    const supervisor = new BotSupervisor({
      store, bots, brain: new CodexBrain(),
      terminal: new TmuxAgentTerminal(runner, new HookStateService(runner)),
      checks: new RemoteHostCheckRunner(runner),
      hosts: { host: () => e2eHost, session: (_hostId, id) => sessions.get(id) },
      notify: (notice) => console.log(`[通知] ${notice.title}：${notice.body}`),
    });
    let conversationId = bots.snapshot().conversations[0].id;
    if (process.env.MOSHI_E2E_GROUP) {
      // Group with an Auto lead: messages have no @, so the lead dispatches and confirms.
      const member = bots.createBot({ name: "执行者", avatar: "🛠", avatarKind: "emoji", responsibility: "在会话里完成具体工作", environment: "本机" }).bot;
      const group = bots.createGroup({ name: "e2e 小组", memberIds: ["personal-assistant", member.id] });
      bots.setLead(group.id, "personal-assistant", "auto");
      conversationId = group.id;
    }
    const ids = planned.flatMap((task, index) => supervisor.createExecutions({
      conversationId,
      clientMessageId: `e2e-${index}`,
      goal: task.goal,
      targets: [{ hostId: e2eHost.id, sessionId: `e2e-${task.session}` }],
    }).map((execution) => execution.id));

    const started = Date.now();
    let printed = 0;
    const lastStates = new Map<string, string>();
    const answered = new Set<string>();
    const log = (): void => {
      const messages = bots.messages(conversationId, { limit: 500 });
      for (const message of messages.slice(printed)) console.log(`\n[${message.sender}] ${message.text}`);
      printed = messages.length;
    };
    for (;;) {
      await supervisor.tick();
      await supervisor.idle();
      log();
      const current = ids.map((id) => store.get(id)!);
      for (const execution of current) {
        const label = `${execution.state}${execution.waitingFor ? `(${execution.waitingFor})` : ""}`;
        if (lastStates.get(execution.id) !== label) {
          console.log(`\n=== ${new Date().toISOString()} ${execution.target} #${ids.indexOf(execution.id)} state: ${label} rounds=${execution.rounds}`);
          lastStates.set(execution.id, label);
        }
      }
      if (current.every((execution) => ["done", "failed", "cancelled"].includes(execution.state))) break;
      for (const execution of current) {
        if (execution.state === "waiting_user" && execution.waitingFor === "plan") {
          await supervisor.confirmPlan(execution.id);
        } else if (execution.state === "waiting_approval") {
          const approval = store.pendingApproval(execution.id);
          if (approval && !answered.has(approval.id)) {
            answered.add(approval.id);
            console.log(`\n[测试扮演用户] ${approval.risk === "hard_floor" ? "拒绝" : "批准"}：${approval.command}（风险 ${approval.risk}）`);
            await supervisor.decideApproval(approval.id, approval.risk !== "hard_floor");
          }
        } else if (execution.state === "waiting_user" && execution.waitingFor === "question") {
          const key = `${execution.id}:${execution.question}`;
          if (!answered.has(key)) {
            answered.add(key);
            const mention = process.env.MOSHI_E2E_GROUP ? `@${bots.getBot(execution.botId)?.name ?? ""} ` : "";
            const reply = /确认完成/u.test(execution.question ?? "") ? "确认完成" : "按你的判断继续";
            supervisor.onUserMessage(bots.appendMessage({ conversationId, sender: "me", text: `${mention}${reply}` }).message);
          }
        }
      }
      if (Date.now() - started > 30 * 60_000) throw new Error("e2e timed out");
      await new Promise((resolve) => setTimeout(resolve, 2_500));
    }
    const finals = ids.map((id) => store.get(id)!);
    for (const execution of finals) {
      console.log(`\n${execution.target}: ${execution.state} start=${execution.startedAt} finish=${execution.finishedAt}`);
      console.log("  events:", store.events(execution.id).map((event) => event.kind).join(" → "));
      console.log("  approvals:", JSON.stringify(store.approvals(execution.id).map(({ command, risk, decision, decidedBy }) => ({ command: command.slice(0, 80), risk, decision, decidedBy }))));
    }
    // Tasks sharing a session never overlap (B-14).
    for (const [index, execution] of finals.entries()) {
      for (const earlier of finals.slice(0, index)) {
        if (earlier.target !== execution.target) continue;
        expect(Date.parse(execution.startedAt!)).toBeGreaterThanOrEqual(Date.parse(earlier.finishedAt!));
      }
    }
    expect(finals.map((execution) => execution.state)).toEqual(finals.map(() => "done"));
    expect(finals.every((execution) => execution.verification?.passed)).toBe(true);
    core.close();
  }, 35 * 60_000);
});
