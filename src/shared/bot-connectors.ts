// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Bot connectors: webhooks a Bot is woken by, GitHub (several accounts, PR events, replies), GitLab
// (a token per host, MR events, replies), and who may wake each Bot (Orca's Who can ask, with its
// access requests and the confirm that spells out what a grant allows). Moshi has no cloud: its own
// HTTP listener takes webhook calls, and PR/MR events are polled from this Mac.
import type { LeadLevel } from "./bot-contracts";
import { CHAT_SOURCE_NAMES, isChatSource, type ChatSource } from "./chat-connectors";
import type { WebhookFilters } from "./webhook-matcher";

// ---- Webhooks ----------------------------------------------------------------------------------

export const WEBHOOK_HOOK_ID_PATTERN = /^wh_[A-Za-z0-9]{16}$/u;
export const WEBHOOK_CALL_ID_PATTERN = /^call_[A-Za-z0-9]{20}$/u;
/** 256 random bits, base64url. The prefix lets a secret pasted by mistake be found and scrubbed. */
export const WEBHOOK_SECRET_PREFIX = "moshiwh_";
export const WEBHOOK_SECRET_PATTERN = /^moshiwh_[A-Za-z0-9_-]{43}$/u;
/** Callers POST to <base>/hooks/<hookId>. Generic hooks take a header/path token; provider hooks verify their standard signature/token. */
export const WEBHOOK_PATH_PREFIX = "/hooks/";
export const WEBHOOK_DEFAULT_PORT = 47821;

export const WEBHOOK_LIMITS = {
  /** What a caller may send; a larger body is a 413. */
  maxBodyBytes: 1024 * 1024,
  maxHeaderValueLength: 1024,
  maxHeaders: 60,
  /** Calls each hook takes before it says 429. */
  perHookPerMinute: 30,
  perHookPerHour: 200,
  /** Verified deliveries across all hooks. */
  allPerMinute: 240,
  /** Rejected requests at the HTTP entry point. */
  rejectedPerMinute: 240,
  rejectedPerPeerPerMinute: 60,
  rejectedLoopbackPerMinute: 180,
  /** Concurrent body reads and verification, bounded even when a caller presents credentials. */
  pendingVerification: 64,
  pendingVerificationPerPeer: 8,
  pendingVerificationLoopback: 32,
  /** Recent calls kept per hook. */
  callsKept: 50,
  /** The body or picked fields quoted to the Bot. */
  materialChars: 8_000,
  /** What recent calls keep of a body. */
  previewChars: 2_000,
  nameLength: 80,
  hooksPerBot: 20,
} as const;

export function webhookPath(hookId: string): string {
  return `${WEBHOOK_PATH_PREFIX}${hookId}`;
}

/** Woke: the Bot was woken. Ignored: the filters didn't pass it. Refused: who can ask, a paused hook or a deleted Bot. Limited: too many calls. */
export const WEBHOOK_CALL_STATES = ["woke", "ignored", "refused", "limited"] as const;
export type WebhookCallState = (typeof WEBHOOK_CALL_STATES)[number];

export const WEBHOOK_KINDS = ["generic", "github", "gitlab"] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];

export type BotWebhookView = {
  kind: WebhookKind;
  id: string;
  botId: string;
  name: string;
  enabled: boolean;
  filters: WebhookFilters;
  createdAt: number;
  secretSetAt: number;
  lastCallAt: number | null;
  /** The full URL while the listener is on; null while it is off. */
  url: string | null;
};

export type BotWebhookCall = {
  id: string;
  hookId: string;
  receivedAt: number;
  state: WebhookCallState;
  /** Why it was ignored, refused or limited; null when it woke the Bot. */
  reason: string | null;
  subject: string | null;
  contentType: string | null;
  size: number;
  /** A test call from the Bot's settings, not from a sender. */
  sample: boolean;
  /** The start of the scrubbed body. */
  preview: string;
  /** Header names and values, without credentials, signatures, cookies or proxy headers. */
  headers: Record<string, string>;
};

/** Public result of Create/Rotate. Secrets stay in main (provider secrets in Keychain); copy uses main. */
export type BotWebhookCreated = { hook: BotWebhookView };

export type WebhookServerSettings = {
  enabled: boolean;
  /** Listen on every network interface, not only 127.0.0.1. */
  lan: boolean;
  port: number;
};

export const DEFAULT_WEBHOOK_SERVER: WebhookServerSettings = { enabled: false, lan: false, port: WEBHOOK_DEFAULT_PORT };

export type WebhookServerStatus = {
  settings: WebhookServerSettings;
  listening: boolean;
  /** Base addresses callers can use, e.g. http://127.0.0.1:47821 and this Mac's LAN addresses. */
  addresses: string[];
  error: string | null;
};

// ---- GitHub -----------------------------------------------------------------------------------

export type GitHubAccountView = {
  host: string;
  user: string;
  /** The account gh uses for the host by default. */
  active: boolean;
  /** "env": a GH_TOKEN in gh's environment, which cannot be chosen per Bot. */
  source: "keyring" | "env";
  scopes: string[];
};

export type GitHubOrgView = {
  host: string;
  login: string;
  /** "found": Refresh found it through the account; "added": the user typed it. */
  source: "found" | "added";
  /** The account that found it. */
  account: string | null;
};

export type GitHubConnectorView = {
  ghAvailable: boolean;
  accounts: GitHubAccountView[];
  orgs: GitHubOrgView[];
  error: string | null;
  checkedAt: number | null;
};

// ---- GitLab -----------------------------------------------------------------------------------

export type GitLabAccountView = {
  host: string;
  baseUrl: string;
  user: string;
  active: boolean;
  /** "glab": stored in glab's config/keyring; "env": GITLAB_TOKEN in environment. */
  source: "glab" | "env";
};

export type GitLabConnectorView = {
  glabAvailable: boolean;
  accounts: GitLabAccountView[];
  error: string | null;
  checkedAt: number | null;
};

export type GitLabHostView = {
  /** `https://gitlab.example.com`. */
  baseUrl: string;
  host: string;
  /** Who the token or glab login belongs to. */
  username: string | null;
  /** True when a Personal Access Token is saved in the Keychain. */
  tokenSaved: boolean;
  /** "token": saved Keychain PAT; "glab": auto-detected via local glab CLI. */
  source?: "token" | "glab";
  addedAt: number;
  lastError: string | null;
};

/** A self-hosted or gitlab.com base address, normalized; null when it is not one Moshi sends a token to. */
export function normalizeGitLabBaseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/\/+$/u, "");
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//iu.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  // Only https: a token sent in the clear is a token given away. No credentials or query in the address.
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !url.hostname) return null;
  const path = url.pathname.replace(/\/+$/u, "");
  if (path && !/^(?:\/[\w.-]+)+$/u.test(path)) return null;
  return `https://${url.host.toLowerCase()}${path}`;
}

// ---- Per-Bot settings --------------------------------------------------------------------------

export type GitHubAccountBinding = { host: string; user: string };

export type BotConnectorSettings = {
  botId: string;
  github: {
    /** The account the Bot reads and replies as; null: gh's active account for the PR's host. */
    account: GitHubAccountBinding | null;
    /** Post the Bot's reply to a PR comment back on the PR. Off by default. */
    replies: boolean;
    /** Follow PR events only in these orgs (`host/login`); empty: every PR its items link. */
    orgs: string[];
  };
  gitlab: {
    replies: boolean;
  };
};

export function defaultBotConnectorSettings(botId: string): BotConnectorSettings {
  return { botId, github: { account: null, replies: false, orgs: [] }, gitlab: { replies: false } };
}

/** Global connector settings: the webhook listener and how often PRs and MRs are read. */
export type ConnectorGlobalSettings = {
  webhooks: WebhookServerSettings;
  /** Read linked PRs and MRs for new comments, failed checks and merges. */
  forgeEvents: boolean;
  /** Minutes between reads. */
  pollMinutes: number;
};

export const DEFAULT_CONNECTOR_SETTINGS: ConnectorGlobalSettings = { webhooks: DEFAULT_WEBHOOK_SERVER, forgeEvents: true, pollMinutes: 5 };

// ---- Who can ask ------------------------------------------------------------------------------

export type ForgeSource = "github" | "gitlab";

// ---- Chat connectors in Who can ask (Slack, Discord, Linear) ----
/** Where a person who asks a Bot comes from: a forge, or a chat connector. */
export type AccessSource = ForgeSource | ChatSource;
export const ACCESS_SOURCES: readonly AccessSource[] = ["github", "gitlab", "slack", "discord", "linear"];
export const ACCESS_SOURCE_NAMES: Record<AccessSource, string> = { github: "GitHub", gitlab: "GitLab", ...CHAT_SOURCE_NAMES };

export function isAccessSource(value: unknown): value is AccessSource {
  return value === "github" || value === "gitlab" || isChatSource(value);
}
// ---- end chat connectors

/** Anyone: whoever can comment on the PR. Listed: you, the people listed, and repo events (checks, merges). Off: never. */
export const BOT_FORGE_RULES = ["anyone", "listed", "off"] as const;
export type BotForgeRule = (typeof BOT_FORGE_RULES)[number];

export type BotAccessPerson = {
  source: AccessSource;
  /** github.com, a GitHub Enterprise host, or a GitLab host; a Slack team id, discord.com, or a Linear workspace's urlKey. */
  host: string;
  login: string;
  name?: string;
  addedAt: number;
};

export type BotAccessPolicy = {
  botId: string;
  /** Other Bots handing it work in a group. */
  bots: "allow" | "off";
  /** Its webhooks' calls. */
  webhooks: "allow" | "off";
  github: BotForgeRule;
  gitlab: BotForgeRule;
  /** Anyone: whoever can message the Bot there. Listed: you and the people listed. Off: never. */
  slack: BotForgeRule;
  discord: BotForgeRule;
  linear: BotForgeRule;
  people: BotAccessPerson[];
};

export const BOT_ACCESS_MAX_PEOPLE = 100;

const FORGE_LOGIN = /^[\w.-]+(?:\[bot\])?$/u;
const FORGE_HOST = /^[a-z0-9.-]+(?::\d{1,5})?$/u;

/**
 * A GitHub or GitLab account as Moshi reads it from a PR or MR and as Who can ask keeps it: letters,
 * digits, `_`, `.` and `-` (GitLab allows up to 255), and GitHub's `[bot]` suffix for apps such as
 * dependabot[bot]. One rule for both, so an account Moshi can ask about is one it can list. Null when
 * it isn't one.
 */
export function forgeLogin(value: unknown): string | null {
  const login = typeof value === "string" ? value.trim().replace(/^@/u, "") : "";
  return login.length >= 1 && login.length <= 255 && FORGE_LOGIN.test(login) ? login : null;
}

/** A forge host (github.com, a GitHub Enterprise or GitLab host, maybe with a port), in lower case; null when it isn't one. */
export function forgeHost(value: unknown): string | null {
  const host = typeof value === "string" ? value.trim().toLowerCase() : "";
  return host.length >= 1 && host.length <= 255 && FORGE_HOST.test(host) ? host : null;
}

export function defaultBotAccessPolicy(botId: string): BotAccessPolicy {
  return { botId, bots: "allow", webhooks: "allow", github: "listed", gitlab: "listed", slack: "listed", discord: "listed", linear: "listed", people: [] };
}

/** Who or what is asking a Bot to wake. A forge event with no login is the repo's own (a check, a merge). */
export type BotAsker =
  | { kind: "owner" }
  | { kind: "bot"; botId: string }
  | { kind: "webhook"; hookId: string }
  | { kind: ForgeSource; host: string; login: string | null; name?: string; own?: boolean }
  /** A chat connector's person: always someone (a Slack or Discord user id, a Linear user id). */
  | { kind: ChatSource; host: string; login: string; name?: string; own?: boolean };

export type BotAccessDecision =
  | { allowed: true; as: "owner" | "member" | "bot" | "webhook" | "repo" | "anyone" }
  | { allowed: false; ask: boolean; reason: string };

function samePerson(person: Pick<BotAccessPerson, "source" | "host" | "login">, source: AccessSource, host: string, login: string): boolean {
  return person.source === source && person.host.toLowerCase() === host.toLowerCase() && person.login.toLowerCase() === login.toLowerCase();
}

export function isListedPerson(policy: BotAccessPolicy, source: AccessSource, host: string, login: string): boolean {
  return policy.people.some((person) => samePerson(person, source, host, login));
}

/** Whether `asker` may wake the Bot, and whether a refusal should become an access request. */
export function botAccessDecision(policy: BotAccessPolicy, asker: BotAsker): BotAccessDecision {
  switch (asker.kind) {
    case "owner": return { allowed: true, as: "owner" };
    case "bot": return policy.bots === "allow" ? { allowed: true, as: "bot" } : { allowed: false, ask: false, reason: "「谁可以叫它」不接受其他 Bot" };
    case "webhook": return policy.webhooks === "allow" ? { allowed: true, as: "webhook" } : { allowed: false, ask: false, reason: "「谁可以叫它」关掉了 Webhook" };
    case "github":
    case "gitlab":
    case "slack":
    case "discord":
    case "linear": {
      const rule = policy[asker.kind];
      const name = ACCESS_SOURCE_NAMES[asker.kind];
      if (rule === "off") return { allowed: false, ask: false, reason: `「谁可以叫它」关掉了 ${name}` };
      if (asker.login === null) return { allowed: true, as: "repo" };
      if (asker.own) return { allowed: true, as: "owner" };
      if (rule === "anyone") return { allowed: true, as: "anyone" };
      return isListedPerson(policy, asker.kind, asker.host, asker.login)
        ? { allowed: true, as: "member" }
        : { allowed: false, ask: true, reason: `${isChatSource(asker.kind) && asker.name ? asker.name : `@${asker.login}`} 不在「谁可以叫它」里` };
    }
  }
}

// ---- Access requests ---------------------------------------------------------------------------

export const BOT_ACCESS_REQUEST_STATES = ["waiting", "granted", "declined"] as const;
export type BotAccessRequestState = (typeof BOT_ACCESS_REQUEST_STATES)[number];

export type BotAccessRequest = {
  id: string;
  botId: string;
  botName: string;
  source: AccessSource;
  host: string;
  login: string;
  name: string | null;
  /** Where they asked: `owner/repo#41`, `group/project!12`, `#general`, `ENG-42`. */
  place: string;
  url: string | null;
  /** The start of what they wrote, as material. */
  excerpt: string;
  /** Events held for the Bot until the request is answered. */
  held: number;
  state: BotAccessRequestState;
  createdAt: number;
  decidedAt: number | null;
};

/** One line of what a grant lets them do, in the order the confirm lists them. */
export type BotAccessConfirmRow =
  | { kind: "computer" }
  | { kind: "approvals"; level: LeadLevel | null }
  | { kind: "replies"; source: AccessSource; on: boolean }
  | { kind: "held"; count: number };

/** What the confirm says before a grant: who, where, and what they reach through the Bot. */
export type BotAccessGrantFacts = {
  botName: string;
  person: string;
  /** `@dana · GitHub (github.com)`. */
  identity: string;
  place: string;
  /** high: the Bot may act without asking first; medium otherwise. */
  tone: "high" | "medium";
  rows: BotAccessConfirmRow[];
};

/**
 * The confirm's facts, shared by the window and the phone. `approvalLevel`: the Bot's direct chat
 * approval level (which Agent requests the Bot may approve on its own); null when unknown.
 */
export function botAccessGrantFacts(input: {
  request: Pick<BotAccessRequest, "botName" | "source" | "host" | "login" | "name" | "place" | "held">;
  approvalLevel: LeadLevel | null;
  replies: boolean;
}): BotAccessGrantFacts {
  const { request } = input;
  const forge = ACCESS_SOURCE_NAMES[request.source];
  const rows: BotAccessConfirmRow[] = [
    { kind: "computer" },
    { kind: "approvals", level: input.approvalLevel },
    { kind: "replies", source: request.source, on: input.replies },
    ...(request.held > 0 ? [{ kind: "held" as const, count: request.held }] : []),
  ];
  return {
    botName: request.botName,
    person: request.name?.trim() || `@${request.login}`,
    identity: isChatSource(request.source) && request.name ? `${request.name}（${request.login}）· ${forge}（${request.host}）` : `@${request.login} · ${forge}（${request.host}）`,
    place: request.place,
    tone: input.approvalLevel === "readonly" ? "medium" : "high",
    rows,
  };
}

type Language = "zh-CN" | "en";

/** The access confirm's words. Literal, so a skin or plugin can't reword what this security prompt says. */
export const BOT_ACCESS_COPY = {
  "zh-CN": {
    title: (person: string, bot: string) => `让 ${person} 可以叫 ${bot}？`,
    warning: "他们会以你的身份，通过这个 Bot 在你的电脑和主机上做事。",
    computer: "让 Bot 的 Agent 运行命令、读写文件",
    approvalsFull: "Bot 可以不问你就批准 Agent 的请求",
    approvalsAuto: "Bot 可能不问你就批准一部分 Agent 的请求",
    approvalsReadonly: "Agent 要改东西时仍要你批准",
    approvalsUnknown: "Bot 能自己批准哪些请求，看它单聊的批准级别",
    repliesOn: (forge: string) => `Bot 的回复会以你的 ${forge} 账号发到 PR/MR 上`,
    repliesOff: (forge: string) => `Bot 不会往 ${forge} 发回复（这个 Bot 没开「发回回复」）`,
    repliesThread: (source: string) => `Bot 的回复会以 ${source} 上这个 Bot 的身份发回对话，那里的人都能看到`,
    repliesIssue: "Bot 的回复会以你的 Linear 账号发到问题下",
    held: (count: number) => `现在把他们刚才的 ${count} 条留言转给 Bot`,
    trust: "只加你信得过、愿意让他坐在你键盘前的人。随时可以在「谁可以叫它」里移除。",
    confirm: "允许",
    reject: "拒绝",
    cancel: "取消",
    review: "查看…",
  },
  en: {
    title: (person: string, bot: string) => `Let ${person} ask ${bot}?`,
    warning: "They'll act as you, through this Bot, on your computer and hosts.",
    computer: "Have the Bot's Agents run commands and change files",
    approvalsFull: "The Bot may approve Agent requests without asking you",
    approvalsAuto: "The Bot may approve some Agent requests without asking you",
    approvalsReadonly: "Agents still need your approval to change things",
    approvalsUnknown: "What the Bot approves on its own follows its direct chat's approval level",
    repliesOn: (forge: string) => `The Bot's replies are posted to the PR/MR as your ${forge} account`,
    repliesOff: (forge: string) => `The Bot posts nothing to ${forge} (Post replies is off for it)`,
    repliesThread: (source: string) => `The Bot's replies go back to the conversation as the Bot's ${source} identity, for everyone there to see`,
    repliesIssue: "The Bot's replies are posted on the issue as your Linear account",
    held: (count: number) => `Pass their ${count} recent comment(s) to the Bot now`,
    trust: "Add only people you'd trust at your keyboard. You can remove them from Who can ask at any time.",
    confirm: "Allow",
    reject: "Reject",
    cancel: "Cancel",
    review: "Review…",
  },
} as const;

/** One confirm row in words, and whether it warns. */
export function botAccessRowText(row: BotAccessConfirmRow, language: Language = "zh-CN"): { text: string; warn: boolean } {
  const t = BOT_ACCESS_COPY[language];
  switch (row.kind) {
    case "computer": return { text: t.computer, warn: false };
    case "approvals":
      return row.level === "full" ? { text: t.approvalsFull, warn: true }
        : row.level === "auto" ? { text: t.approvalsAuto, warn: true }
          : row.level === "readonly" ? { text: t.approvalsReadonly, warn: false }
            : { text: t.approvalsUnknown, warn: false };
    case "replies": {
      const forge = ACCESS_SOURCE_NAMES[row.source];
      if (row.on && (row.source === "slack" || row.source === "discord")) return { text: t.repliesThread(forge), warn: true };
      if (row.on && row.source === "linear") return { text: t.repliesIssue, warn: true };
      return { text: row.on ? t.repliesOn(forge) : t.repliesOff(forge), warn: row.on };
    }
    case "held": return { text: t.held(row.count), warn: false };
  }
}

// ---- Views --------------------------------------------------------------------------------------

/** Everything a Bot's connectors section shows. */
export type BotConnectorsView = {
  botId: string;
  settings: BotConnectorSettings;
  policy: BotAccessPolicy;
  hooks: BotWebhookView[];
  requests: BotAccessRequest[];
  server: WebhookServerStatus;
  github: GitHubConnectorView;
  gitlab: GitLabHostView[];
  gitlabCli?: GitLabConnectorView;
  /** The Bot's direct chat approval level, for the confirm. */
  approvalLevel: LeadLevel | null;
};

/** The global page in 设置. */
export type ConnectorsOverview = {
  settings: ConnectorGlobalSettings;
  server: WebhookServerStatus;
  github: GitHubConnectorView;
  gitlab: GitLabHostView[];
  gitlabCli?: GitLabConnectorView;
  requests: BotAccessRequest[];
  /** Forge events: when the last read ended and what it said. */
  lastPoll: { at: number; error: string | null } | null;
};

export const connectorChannels = {
  /** → `ConnectorsOverview`. */
  overview: "connectors:overview",
  /** `Partial<ConnectorGlobalSettings>` → `ConnectorsOverview`. */
  settingsSet: "connectors:settings-set",
  /** Reads `gh auth status` and each account's orgs again → `GitHubConnectorView`. */
  githubRefresh: "connectors:github-refresh",
  /** `{ host, login }`; remove `{ host, login }`. */
  githubOrgAdd: "connectors:github-org-add",
  githubOrgRemove: "connectors:github-org-remove",
  /** Reads local `glab` config offline and verifies accounts again → `GitLabConnectorView`. */
  gitlabRefresh: "connectors:gitlab-refresh",
  /** `{ baseUrl, token }`: checks the token with GitLab, keeps it in the Keychain → `GitLabHostView`. The token never comes back. */
  gitlabHostSave: "connectors:gitlab-host-save",
  gitlabHostRemove: "connectors:gitlab-host-remove",
  /** `{ botId }` → `BotConnectorsView`. */
  bot: "connectors:bot",
  /** `{ botId, github?, gitlab? }` → `BotConnectorSettings`. */
  botSettingsSet: "connectors:bot-settings-set",
  /** `{ botId, bots?, webhooks?, github?, gitlab? }` → `BotAccessPolicy`. */
  accessSet: "connectors:access-set",
  /** `{ botId, source, host, login, name? }`; remove `{ botId, source, host, login }`. Both → `BotAccessPolicy`. */
  accessPersonAdd: "connectors:access-person-add",
  accessPersonRemove: "connectors:access-person-remove",
  /** `{ requestId, grant }` → `BotAccessRequest`. Granting adds them and passes what they asked to the Bot. */
  accessDecide: "connectors:access-decide",
  /** `{ requestId }` → `BotAccessGrantFacts`: what the confirm spells out before a grant. */
  accessFacts: "connectors:access-facts",
  /** `{ botId, name, filters? }` → `BotWebhookCreated`. */
  webhookCreate: "connectors:webhook-create",
  /** `{ hookId, name?, enabled?, filters? }` → `BotWebhookView`. */
  webhookUpdate: "connectors:webhook-update",
  /** `{ hookId }` → `BotWebhookCreated`: the old secret stops working at once. */
  webhookRotate: "connectors:webhook-rotate",
  /** `{ hookId, kind: "secret" | "curl" }` → `{ copied: true }`; main writes to the clipboard. */
  webhookCopy: "connectors:webhook-copy",
  /** `{ hookId }`: discard the pending raw secret when its dialog closes. */
  webhookRelease: "connectors:webhook-release",
  webhookDelete: "connectors:webhook-delete",
  /** `{ hookId }` → `BotWebhookCall[]`, newest first. */
  webhookCalls: "connectors:webhook-calls",
  /** `{ hookId, body? }`: a test call through the same path a sender's takes → `BotWebhookCall`. */
  webhookSample: "connectors:webhook-sample",
} as const;
