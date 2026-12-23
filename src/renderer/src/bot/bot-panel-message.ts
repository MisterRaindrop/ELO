// Older Core records and IPC failures carry Chinese diagnostics. Only translate diagnostics here;
// Bot-authored memories, skill descriptions, host names and webhook payloads are user data.
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";

const messages: Record<string, string> = {
  "Bot 不存在": "This Bot no longer exists.",
  "找不到这台主机，请刷新后再试": "Computer not found. Check the list again.",
  "这条记忆已经不在了": "This memory no longer exists.",
  "这条记录已经不在了": "This history entry no longer exists.",
  "这次改动已经撤销过了": "This change has already been undone.",
  "记忆不能为空": "Enter some text for this memory.",
  "主题名不能含有斜杠或控制字符": "Topic names cannot contain slashes or control characters.",
  "这个技能已经不在了": "This skill no longer exists.",
  "原来的技能已经不在了": "The original skill no longer exists.",
  "技能名只能用小写字母、数字和连字符，最多 64 个字符": "Use up to 64 lowercase letters, numbers or hyphens for the skill name.",
  "SKILL.md 要以 --- 包起来的 name 和 description 开头": "Start SKILL.md with name and description fields between --- lines.",
  "SKILL.md 的开头要写 description：这个技能做什么、什么时候用": "Add a description to the SKILL.md header.",
  "现在没有可用的 Bot 大脑来起草整理": "The Bot is unavailable to draft a tidy-up.",
  "记事本里 Bot 自己记的不到两条，还不用整理": "A tidy-up needs at least two memories written by the Bot.",
  "起草之后这些记忆都改过了，请重新整理": "These memories changed. Request a fresh tidy-up.",
  "这份整理已经应用过了": "This draft has already been applied.",
  "这份整理已经放弃了": "This draft was discarded.",
  "这份整理已经不在了": "This draft no longer exists.",
  "不是 Moshi 认识的操作": "Unknown operation",
  "没有写要动哪几行": "No lines specified",
  "同一行写了两次": "Duplicate line reference",
  "提到的行已经不在记事本里了": "A referenced line no longer exists",
  "有一行已经被前面的操作用掉了": "An earlier suggestion already uses this line",
  "动到了用户写的或用户定下的规矩，只有用户能改": "Only you can change this protected memory",
  "一次只能归档一行": "Archive one line at a time",
  "没有写归档的原因": "Missing archive reason",
  "一次整理拿走的行太多了": "Too many lines would be removed",
  "保留的那一行不在要合并的行里": "The line to keep is outside the merge",
  "合并至少要两行": "A merge needs at least two lines",
  "主题名不能用": "Invalid topic name",
  "给 Webhook 起个名字": "Enter a webhook name.",
  "这个 Webhook 已不存在": "This webhook no longer exists.",
  "这个 Webhook 已暂停": "This webhook is paused.",
  "这个 Webhook 的 Bot 已删除": "This Bot was deleted.",
  "内容嵌套太深或太大，没有处理": "The payload is too large or too deeply nested.",
  "这个账号不在 gh 的登录里（或是环境变量里的令牌，不能按 Bot 选）。先刷新 GitHub 账号。": "Refresh GitHub accounts and select an account saved by gh.",
};

export function botPanelMessage(text: string, language?: Language, fallback = "The operation could not be completed."): string {
  const lang = activeLanguage(language);
  if (lang !== "en" || !/\p{Script=Han}/u.test(text)) return text;
  const english = text.split(" / ").at(-1);
  if (english && !/\p{Script=Han}/u.test(english)) return english;
  if (messages[text]) return messages[text];
  if (text.includes("不能写密码、token、密钥")) return "Remove passwords, tokens and keys before saving.";
  if (text.startsWith("记事本已满")) return "The notebook is full. Remove a memory to make room.";
  if (text.includes("可以用的主机里")) return "This Bot does not have access to that computer.";
  if (text.includes("只能在这台 Mac 上运行")) return "This Agent can only run on this Mac.";
  if (text.startsWith("已经有叫 ")) return "A skill with this name already exists.";
  if (text.startsWith("调用太频繁")) return "The webhook rate limit was reached.";
  const limit = text.match(/^(.+?)最多 (\d+) (个字符|个字|KB|个技能|个 Webhook)/u);
  if (limit) {
    const units: Record<string, string> = { "个字符": "characters", "个字": "characters", KB: "KB", "个技能": "skills", "个 Webhook": "webhooks" };
    return `Limit: ${limit[2]} ${units[limit[3]]}.`;
  }
  const skipped = text.match(/^第 (\d+) 个[^：]+：(.+)$/u);
  if (skipped) return `Suggestion ${skipped[1]}: ${botPanelMessage(skipped[2], lang, "Invalid suggestion")}`;
  return fallback;
}
