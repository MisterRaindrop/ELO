import type { Language } from "../../../../shared/contracts";
const zh = {
  identity: "身份", picture: "头像", editPicture: "更换头像", rename: "重命名", editBio: "编辑简介", bioPlaceholder: "补充这个 Bot 的主要职责…",
  name: "名字", botName: "Bot 名称", responsibility: "主要职责", computer: "电脑", followWorkspace: "跟随工作区",
  agent: "智能体", model: "模型", effort: "思考深度", followChat: "跟随对话", permission: "权限", permissionSameAsChat: "与对话相同",
  permissionScope: "权限在对话中设置。", permissionHint: "在私聊或群聊的输入框旁选择只读、Auto 或完全访问。",
  schedule: "计划", lookAround: "定期巡视", upkeep: "整理记忆", weekly: "每周", off: "已关闭",
  lookEveryShort: { "every-4h": "4 小时", "every-2h": "2 小时", "twice-daily": "每天两次", mornings: "每天早上" } as const,
  soulAndMemory: "约束与记忆", soul: "约束", memory: "记忆", journal: "日志",
  unsaved: "有未保存的修改",
  access: "访问权限", connectors: "连接器", whoCanAsk: "谁可以提问", tools: "工具", skills: "技能",
  none: "无", onlyYou: "仅你", youAndList: (count: number) => count > 0 ? `你和 ${count} 人` : "仅你", anyone: "任何人",
  memoryCount: (count: number) => count > 0 ? `${count} 条` : "无",
  journalCount: (count: number) => count > 0 ? `${count} 条` : "无",
  countText: (count: number) => count > 0 ? String(count) : "无",
  toolsHint: "Agent 使用它已有的工具。插件工具由全局插件设置管理；这个 Bot 的技能在「技能」中管理。",
  notifications: "通知", notices: "需要你时提醒", followsApp: "跟随全局设置",
  notificationsHint: "Bot 任务需要你确认方案、批准操作或做决定，以及群聊预算用完时会通知你。通知由 ELO 和系统通知设置管理。",
  other: "其他", deleteBot: "删除 Bot…", deleteTitle: "删除这个 Bot？", deleteHint: (name: string) => `“${name}”会从联系人、会话和群聊成员中移除。`,
  remove: "删除", cancel: "取消", save: "保存", saving: "正在保存…", saved: "已保存", back: "返回", retry: "重试", gone: "这个 Bot 已删除。",
  image: "上传自定义图片", animal: "动物头像", imageFailed: "这张图片不能用，请换一张。",
  pauseHint: "要暂停正在推进的任务，在对应对话中点「暂停」。", globalHint: "全局任务预算与运行恢复在设置 › Bots 中管理。",
};
type Copy = {
  identity: string; picture: string; editPicture: string; rename: string; editBio: string; bioPlaceholder: string;
  name: string; botName: string; responsibility: string; computer: string; followWorkspace: string;
  agent: string; model: string; effort: string; followChat: string; permission: string; permissionSameAsChat: string;
  permissionScope: string; permissionHint: string;
  schedule: string; lookAround: string; upkeep: string; weekly: string; off: string;
  lookEveryShort: Readonly<Record<"every-4h" | "every-2h" | "twice-daily" | "mornings", string>>;
  soulAndMemory: string; soul: string; memory: string; journal: string;
  unsaved: string;
  access: string; connectors: string; whoCanAsk: string; tools: string; skills: string;
  none: string; onlyYou: string; youAndList: (count: number) => string; anyone: string;
  memoryCount: (count: number) => string; journalCount: (count: number) => string; countText: (count: number) => string;
  toolsHint: string; notifications: string; notices: string; followsApp: string; notificationsHint: string;
  other: string; deleteBot: string; deleteTitle: string; deleteHint: (name: string) => string;
  remove: string; cancel: string; save: string; saving: string; saved: string; back: string; retry: string; gone: string;
  image: string; animal: string; imageFailed: string; pauseHint: string; globalHint: string;
};
const en: Copy = {
  identity: "Identity", picture: "Picture", editPicture: "Edit picture", rename: "Rename", editBio: "Edit responsibility", bioPlaceholder: "Describe what this Bot focuses on…",
  name: "Name", botName: "Bot name", responsibility: "Responsibility", computer: "Computer", followWorkspace: "Follow workspace",
  agent: "Agent", model: "Model", effort: "Thinking depth", followChat: "Follow conversation", permission: "Permissions", permissionSameAsChat: "Same as chats",
  permissionScope: "Permissions are set in each conversation.", permissionHint: "Choose Read-only, Auto or Full access beside the composer in a direct or group chat.",
  schedule: "Schedule", lookAround: "Look around", upkeep: "Memory upkeep", weekly: "Weekly", off: "Off",
  lookEveryShort: { "every-4h": "4h", "every-2h": "2h", "twice-daily": "2x daily", mornings: "Mornings" },
  soulAndMemory: "Constraints & memory", soul: "Constraints", memory: "Memory", journal: "Journal",
  unsaved: "Unsaved changes",
  access: "Access", connectors: "Connectors", whoCanAsk: "Who can ask", tools: "Tools", skills: "Skills",
  none: "None", onlyYou: "Only you", youAndList: (count: number) => count > 0 ? `You + ${count}` : "Only you", anyone: "Anyone",
  memoryCount: (count: number) => count > 0 ? `${count}` : "None",
  journalCount: (count: number) => count > 0 ? `${count}` : "None",
  countText: (count: number) => count > 0 ? String(count) : "None",
  toolsHint: "The Agent uses its existing tools. Plugin tools are managed in global plugin settings; this Bot’s skills are managed in Skills.",
  notifications: "Notifications", notices: "When it needs you", followsApp: "App settings",
  notificationsHint: "Bot tasks notify you when a plan, approval or decision needs you, or a group uses its budget. ELO and system notification settings manage delivery.",
  other: "Other", deleteBot: "Delete Bot…", deleteTitle: "Delete this Bot?", deleteHint: (name) => `“${name}” will be removed from contacts, conversations and group membership.`,
  remove: "Delete", cancel: "Cancel", save: "Save", saving: "Saving…", saved: "Saved", back: "Back", retry: "Retry", gone: "This Bot was deleted.",
  image: "Upload custom picture", animal: "Animal picture", imageFailed: "This picture cannot be used. Choose another.",
  pauseHint: "Pause a running task in its conversation.", globalHint: "Global task budgets and runtime recovery are managed in Settings › Bots.",
};
export const botSettingsCopy = (language?: Language): Copy => language === "en" ? en : zh;
export type BotSettingsPage = "identity" | "computer" | "agent" | "permissions" | "look-around" | "memory-upkeep" | "soul" | "memory" | "journal" | "connectors" | "who-can-ask" | "tools" | "skills" | "notifications";
