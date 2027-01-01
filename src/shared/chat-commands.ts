import type { ChatSlashCommand } from "./structured-chat";

/** Only used until the first live ACP list, including an explicitly empty list. */
export const ANTIGRAVITY_COMMANDS: readonly ChatSlashCommand[] = [
  { name: "plan", description: "先出计划，确认后再动手", inputHint: "[任务]" },
  { name: "grill-me", description: "先追问需求，问清再开工", inputHint: "[任务]" },
  { name: "goal", description: "设定目标，持续推进到达成", inputHint: "<目标>" },
  { name: "compact", description: "压缩上下文", inputHint: "[保留重点]" },
  { name: "boost", description: "加大投入，加速完成", inputHint: "<任务>" },
  { name: "swarm", description: "拆给多个 Agent 并行处理", inputHint: "<任务>" },
  { name: "browser", description: "在浏览器里完成任务", inputHint: "<任务>" },
  { name: "schedule", description: "安排定时任务" },
  { name: "teamwork", description: "组建协作小队" },
  { name: "learn", description: "从这次会话提炼经验" },
  { name: "run-workflow", description: "运行已保存的工作流" },
  { name: "usage", description: "查看用量与额度" },
];

/** Terminal commands supplied by the CLI, before adding workspace skills. */
export const TERMINAL_COMMANDS: Readonly<Record<string, readonly ChatSlashCommand[]>> = {
  antigravity: ANTIGRAVITY_COMMANDS,
  claude: [
    { name: "compact", description: "压缩上下文", inputHint: "[保留重点]" },
    { name: "clear", description: "清空对话" },
    { name: "review", description: "审查代码变更" },
    { name: "cost", description: "查看本次花费" },
    { name: "init", description: "生成 CLAUDE.md" },
    { name: "security-review", description: "检查当前变更的安全性" },
    { name: "simplify", description: "检查并简化代码" },
    { name: "debug", description: "排查当前会话的问题", inputHint: "[问题]" },
  ],
  codex: [
    { name: "compact", description: "压缩上下文" },
    { name: "review", description: "审查代码变更" },
    { name: "diff", description: "查看当前改动" },
    { name: "model", description: "切换模型" },
    { name: "status", description: "查看会话状态" },
  ],
};
