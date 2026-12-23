// What the Bot profile (soul, memory, journal, skills) and the new-Bot flow say, in Chinese and English.
import type { BotTidyUpRetireReason } from "../../../shared/bot-core-contracts";
import type { Language } from "../../../shared/contracts";

export interface BotCoreCopy {
  tabs: { label: string; soul: string; memory: string; journal: string; skills: string };
  soul: { hint: string; label: string; placeholder: string; save: string; saved: string; revert: string; fromTemplate(name: string): string };
  memory: {
    heading: string; addShort: string; notebook: string; archive: string; empty: string; entry: string; edit: string; delete: string; move(text: string): string;
    newTopic: string; topicName: string; topic: string; add: string; cancel: string; save: string; byBot: string; byUser: string; omitted: string;
    clear: string; clearConfirm(count: number): string; clearAll: string; editingGone: string;
  };
  history: {
    show: string; hide: string; title: string; empty: string; undo: string; undone: string; kept(count: number): string;
    authors: Record<"user" | "bot" | "undo" | "tidy-up", string>; add: string; update: string; remove: string; moved(from: string, to: string): string;
  };
  tidy: {
    start: string; drafting: string; hint: string; title: string; apply: string; discard: string; nothing: string; skipped: string;
    merge(keep: string, count: number): string; retire(text: string, reason: string): string; demote(count: number, topic: string): string;
    reasons: Record<BotTidyUpRetireReason, string>; applied(count: number): string;
  };
  journal: { hint: string; empty: string; more: string };
  skills: {
    hint: string; empty: string; add: string; edit: string; delete: string; reveal: string; name: string; text: string; save: string; cancel: string;
    confirmDelete(name: string): string; starter: string;
  };
  newBot: {
    title: string; purpose: string; purposePlaceholder: string; next: string; suggesting: string; skip: string; orTemplate: string; back: string;
    name: string; useName(name: string): string; tab: string; line: string; linePlaceholder: string; soul: string; soulHint: string; skills: string;
    create: string; creating: string; drafted: string; animal: string; fromTemplate(name: string): string; reports: string; close: string;
  };
}

const zh: BotCoreCopy = {
  tabs: { label: "Bot 资料", soul: "灵魂", memory: "记忆", journal: "日志", skills: "技能" },
  soul: {
    hint: "它怎么做事、绝不做什么。每次回复和任务都会带上；主要职责单独填写。",
    label: "灵魂内容",
    placeholder: "# 名字\n\n## 我怎么做事\n\n- …\n\n## 绝不\n\n- …",
    save: "保存灵魂", saved: "已保存", revert: "还原",
    fromTemplate: (name) => `从模板“${name}”创建`,
  },
  memory: {
    heading: "记忆内容", addShort: "添加",
    notebook: "记事本", archive: "归档", empty: "还没有记忆。", entry: "记忆内容",
    edit: "编辑", delete: "删除", move: (text) => `移动：${text}`, newTopic: "新主题…", topicName: "新主题的名字", topic: "主题",
    add: "添加一条", cancel: "取消", save: "保存", byBot: "Bot 记下", byUser: "你写的", omitted: " · 篇幅外，暂不带给 Bot",
    clear: "清空…", clearConfirm: (count) => `清空全部 ${count} 条？`, clearAll: "清空",
    editingGone: "正在编辑的记忆已被删除；草稿已保留，可以作为新条目保存或取消。",
  },
  history: {
    show: "历史", hide: "收起历史", title: "改动历史", empty: "还没有改动。", undo: "撤销", undone: "已撤销",
    kept: (count) => `${count} 条在那之后又改过，保留了现在的样子。`,
    authors: { user: "你", bot: "Bot", undo: "撤销", "tidy-up": "整理" },
    add: "记下", update: "改成", remove: "删掉", moved: (from, to) => `从${from}移到${to}`,
  },
  tidy: {
    start: "整理…", drafting: "Bot 正在起草整理…",
    hint: "Bot 起草把哪些记忆合并、归档或移到主题，不改写文字。你勾选后才应用，应用后可以在历史里撤销。",
    title: "整理草稿", apply: "应用所选", discard: "放弃", nothing: "Bot 觉得现在不用整理。", skipped: "没有采用的建议",
    merge: (keep, count) => `合并：保留“${keep}”，把 ${count} 条说法相同的移进归档`,
    retire: (text, reason) => `归档“${text}”（${reason}）`,
    demote: (count, topic) => `把 ${count} 条移到主题“${topic}”`,
    reasons: { stale: "过时了", done: "已完成", wrong: "不对", "not-a-lesson": "不是长期经验" },
    applied: (count) => `已整理 ${count} 条，可以在历史里撤销。`,
  },
  journal: { hint: "Bot 每完成一件工作记一行，带上它开的 PR / MR。", empty: "还没有完成的工作。", more: "更早的" },
  skills: {
    hint: "这个 Bot 可用的技能。",
    empty: "还没有技能。", add: "新建技能", edit: "编辑", delete: "删除", reveal: "在 Finder 中显示", name: "技能名", text: "SKILL.md 内容", save: "保存", cancel: "取消",
    confirmDelete: (name) => `删除技能 ${name}？`,
    starter: "---\ndescription: 这个技能做什么、什么时候用\n---\n\n# 标题\n\n1. 第一步\n2. 第二步\n",
  },
  newBot: {
    title: "创建 Bot", purpose: "它是做什么的？", purposePlaceholder: "例如：每天看一遍 CI，失败了告诉我是偶发还是真坏了",
    next: "下一步", suggesting: "正在起名…", skip: "直接填写", orTemplate: "或者从模板开始", back: "上一步",
    name: "Bot 名称", useName: (name) => `用“${name}”`, tab: "Tab", line: "主要职责", linePlaceholder: "它主要负责什么？",
    soul: "灵魂", soulHint: "它是谁、怎么做事、绝不做什么。可以改，创建后也能在 Bot 设置里改。", skills: "带上的技能",
    create: "创建", creating: "正在创建…", drafted: "Bot 大脑暂时不可用，这是本地起草的草稿。", animal: "换一个形象",
    fromTemplate: (name) => `从模板“${name}”`, reports: "它会这样汇报", close: "关闭",
  },
};

const en: BotCoreCopy = {
  tabs: { label: "Bot profile", soul: "Soul", memory: "Memory", journal: "Journal", skills: "Skills" },
  soul: {
    hint: "How it works and what it never does. Every reply and task carries it; write its role separately.",
    label: "Soul text",
    placeholder: "# Name\n\n## How I work\n\n- …\n\n## Never\n\n- …",
    save: "Save soul", saved: "Saved", revert: "Revert",
    fromTemplate: (name) => `Made from the ${name} template`,
  },
  memory: {
    heading: "Memories", addShort: "Add",
    notebook: "Notebook", archive: "Archive", empty: "No memories yet.", entry: "Memory text",
    edit: "Edit", delete: "Delete", move: (text) => `Move: ${text}`, newTopic: "New topic…", topicName: "New topic name", topic: "Topic",
    add: "Add a line", cancel: "Cancel", save: "Save", byBot: "Bot wrote", byUser: "You wrote", omitted: " · past what a reply carries",
    clear: "Clear…", clearConfirm: (count) => `Clear all ${count} lines?`, clearAll: "Clear",
    editingGone: "The line you were editing was deleted; your draft is kept and can be saved as a new line.",
  },
  history: {
    show: "History", hide: "Hide history", title: "Changes", empty: "No changes yet.", undo: "Undo", undone: "Undone",
    kept: (count) => `${count} changed since, so they stay as they are now.`,
    authors: { user: "You", bot: "Bot", undo: "Undo", "tidy-up": "Tidy-up" },
    add: "Added", update: "Changed to", remove: "Removed", moved: (from, to) => `Moved from ${from} to ${to}`,
  },
  tidy: {
    start: "Tidy up…", drafting: "The Bot is drafting a tidy-up…",
    hint: "The Bot drafts which lines to merge, archive or move into topics, never rewording them. Nothing changes until you apply what you tick; History can undo it.",
    title: "Tidy-up draft", apply: "Apply selected", discard: "Discard", nothing: "The Bot sees nothing to tidy now.", skipped: "Suggestions left out",
    merge: (keep, count) => `Merge: keep “${keep}”, archive ${count} saying the same`,
    retire: (text, reason) => `Archive “${text}” (${reason})`,
    demote: (count, topic) => `Move ${count} to topic “${topic}”`,
    reasons: { stale: "stale", done: "done", wrong: "wrong", "not-a-lesson": "not a lasting lesson" },
    applied: (count) => `Tidied ${count} lines; History can undo it.`,
  },
  journal: { hint: "One line each time the Bot finishes a piece of work, with its pull or merge requests.", empty: "No finished work yet.", more: "Earlier" },
  skills: {
    hint: "Skills available to this Bot.",
    empty: "No skills yet.", add: "New skill", edit: "Edit", delete: "Delete", reveal: "Show in Finder", name: "Skill name", text: "SKILL.md text", save: "Save", cancel: "Cancel",
    confirmDelete: (name) => `Delete skill ${name}?`,
    starter: "---\ndescription: What this skill does and when to use it\n---\n\n# Title\n\n1. First step\n2. Second step\n",
  },
  newBot: {
    title: "New Bot", purpose: "What is it for?", purposePlaceholder: "For example: look at CI every day and tell me whether a failure is flaky or real",
    next: "Next", suggesting: "Naming…", skip: "Fill in myself", orTemplate: "Or start from a template", back: "Back",
    name: "Name", useName: (name) => `Use “${name}”`, tab: "Tab", line: "What it does", linePlaceholder: "What is it mainly for?",
    soul: "Soul", soulHint: "Who it is, how it works and what it never does. Edit it now or later in its settings.", skills: "Skills it comes with",
    create: "Create", creating: "Creating…", drafted: "The Bot brain isn't available right now; this is a local draft.", animal: "Another picture",
    fromTemplate: (name) => `From ${name}`, reports: "What it reports", close: "Close",
  },
};

export function botCoreCopy(language: Language = "zh-CN"): BotCoreCopy {
  return language === "en" ? en : zh;
}
