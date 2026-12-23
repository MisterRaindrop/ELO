// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Slack's and Discord's message markup as plain words (Orca's slack-message-markup): a mention as
// `@Name`, a channel as `#name`, a link as `text (url)`. Labels come from the message and are only ever
// shown as text. The other way, a Bot's markdown reply as Slack's mrkdwn, escaped so nothing in it can
// become a mention or a broadcast (`<!channel>`) of its own.

/** Names by user id, as Moshi has read them. */
export type ChatPeople = ReadonlyMap<string, string>;

// A token holds no `<` or `>`; Slack escapes those inside it.
const SLACK_TOKEN = /<([^<>]+)>/gu;
const SAFE_LINK = /^(?:https?:\/\/|mailto:)/iu;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const BROADCASTS = new Set(["here", "channel", "everyone"]);

function decodeEntities(text: string): string {
  return text.replace(/&(lt|gt|amp);/gu, (_, name: string) => (name === "lt" ? "<" : name === "gt" ? ">" : "&"));
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function prefixed(prefix: string, label: string): string {
  return label.startsWith(prefix) ? label : `${prefix}${label}`;
}

/** One `<…>` token as words; `people` names a bare `<@U…>`, `channels` a bare `<#C…>`. */
function slackTokenText(raw: string, body: string, people: ChatPeople, channels: ChatPeople): string {
  const bar = body.indexOf("|");
  const target = decodeEntities(bar === -1 ? body : body.slice(0, bar));
  const label = bar === -1 ? "" : oneLine(decodeEntities(body.slice(bar + 1)));
  if (target.startsWith("@")) {
    const name = label || people.get(target.slice(1));
    return name ? prefixed("@", name) : "@某人";
  }
  if (target.startsWith("#")) {
    const name = label || channels.get(target.slice(1));
    return name ? prefixed("#", name) : "#频道";
  }
  if (target.startsWith("!")) {
    const command = target.slice(1).split("^")[0] ?? "";
    if (BROADCASTS.has(command)) return `@${command}`;
    if (command === "subteam") return label ? prefixed("@", label) : "@某个用户组";
    return label || raw;
  }
  if (SAFE_LINK.test(target)) return label && label !== target ? `${label} (${target})` : target;
  // Another scheme opens nothing; any other `<…>` is the writer's own text, shown as typed.
  return URL_SCHEME.test(target) ? label || target : raw;
}

/** A Slack message as plain words, mentions as names. */
export function slackPlainText(text: string, people: ChatPeople = new Map(), channels: ChatPeople = new Map()): string {
  return decodeEntities(text.replace(SLACK_TOKEN, (raw, body: string) => slackTokenText(raw, body, people, channels).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")));
}

/** The user ids a Slack message mentions without a label, to name them. */
export function slackMentionedUsers(text: string): string[] {
  return [...new Set([...text.matchAll(/<@([UW][A-Z0-9]{2,})>/gu)].map((match) => match[1]!))];
}

/** The channel ids a Slack message names without a label. */
export function slackMentionedChannels(text: string): string[] {
  return [...new Set([...text.matchAll(/<#([CG][A-Z0-9]{2,})>/gu)].map((match) => match[1]!))];
}

/** Whether a Slack message mentions `userId`. */
export function slackMentions(text: string, userId: string): boolean {
  return new RegExp(`<@${userId}(?:\\|[^<>]*)?>`, "u").test(text);
}

/** A Slack message without its leading mentions of the Bot itself. */
export function stripLeadingSlackMention(text: string, userId: string): string {
  return text.replace(new RegExp(`^\\s*(?:<@${userId}(?:\\|[^<>]*)?>[\\s,:，：]*)+`, "u"), "").trim();
}

/** A Discord message as plain words: user, role and channel mentions as names, custom emoji as `:name:`. */
export function discordPlainText(content: string, people: ChatPeople = new Map(), channels: ChatPeople = new Map()): string {
  return content
    .replace(/<@!?(\d{15,22})>/gu, (_, id: string) => `@${people.get(id) ?? "某人"}`)
    .replace(/<@&(\d{15,22})>/gu, "@某个角色")
    .replace(/<#(\d{15,22})>/gu, (_, id: string) => `#${channels.get(id) ?? "频道"}`)
    .replace(/<a?:(\w{1,40}):\d{15,22}>/gu, ":$1:");
}

/** A Discord message without its leading mentions of the bot user. */
export function stripLeadingDiscordMention(text: string, userId: string): string {
  return text.replace(new RegExp(`^\\s*(?:<@!?${userId}>[\\s,:，：]*)+`, "u"), "").trim();
}

const MARKDOWN_LINK = /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]{1,2000})\)/gu;

/**
 * A Bot's markdown reply as Slack mrkdwn. Everything is escaped first (`&`, `<`, `>`), so no mention,
 * broadcast or link can come from the reply's own text; then bold, strike, headings and links written
 * in markdown become Slack's. Code keeps its fences.
 */
export function markdownToSlack(text: string): string {
  const escape = (value: string) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  const parts = text.split(/(```[\s\S]*?```)/u);
  return parts.map((part, index) => {
    if (index % 2 === 1) return escape(part);
    const links: string[] = [];
    // Links are taken out before escaping, so their address stays whole; the label is escaped.
    const marked = part.replace(MARKDOWN_LINK, (_, label: string, url: string) => {
      links.push(`<${url.replace(/[<>|]/gu, encodeURIComponent)}|${escape(label).replace(/\|/gu, "¦")}>`);
      return `\u0000${links.length - 1}\u0000`;
    });
    return escape(marked)
      .replace(/^#{1,6}\s+(.+)$/gmu, "*$1*")
      .replace(/\*\*([^*\n]+)\*\*/gu, "*$1*")
      .replace(/__([^_\n]+)__/gu, "*$1*")
      .replace(/~~([^~\n]+)~~/gu, "~$1~")
      .replace(/\u0000(\d+)\u0000/gu, (_, index: string) => links[Number(index)] ?? "");
  }).join("");
}
