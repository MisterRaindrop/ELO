// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Chat connectors: Slack, Discord and Linear (Orca's Slack, Discord and Linear connectors, and its
// external-conversation links). Orca reaches them through its cloud; Moshi has none, so this Mac talks
// to them itself: Slack over Socket Mode and Discord over its gateway (WebSockets this Mac opens, no
// public address), Linear by polling its API. Every token stays in the macOS Keychain: none of these
// views carries one.

/** Where a chat connector's conversation comes from. */
export const CHAT_SOURCES = ["slack", "discord", "linear"] as const;
export type ChatSource = (typeof CHAT_SOURCES)[number];

export const CHAT_SOURCE_NAMES: Record<ChatSource, string> = { slack: "Slack", discord: "Discord", linear: "Linear" };

export function isChatSource(value: unknown): value is ChatSource {
  return typeof value === "string" && (CHAT_SOURCES as readonly string[]).includes(value);
}

/** What one socket is doing now. Off: no Bot answers through it, or quitting. */
export const CHAT_CONNECTION_STATES = ["off", "connecting", "connected", "reconnecting", "error"] as const;
export type ChatConnectionState = (typeof CHAT_CONNECTION_STATES)[number];

export const CHAT_LIMITS = {
  /** What one message gives the Bot, after mentions are named and secrets scrubbed. */
  materialChars: 8_000,
  /** Earlier turns of the same thread quoted to the Bot, newest last. */
  historyTurns: 4,
  historyChars: 600,
  /** What the user's chat shows of an incoming message. */
  excerptChars: 500,
  /** A reply posted to Slack (Slack takes 40,000) or Linear; Discord posts it in parts of 2,000. */
  replyChars: 12_000,
  discordMessageChars: 2_000,
  discordParts: 4,
  /** Wakes one connection takes a minute; more are dropped with a note in the thread. */
  wakesPerMinute: 20,
  /** Linked threads listed per view. */
  threadsListed: 50,
  /** A Discord connection's chosen channels. */
  discordChannels: 50,
} as const;

// ---- Slack ---------------------------------------------------------------------------------------

/** A bot token (xoxb-) and an app-level token with connections:write (xapp-), as Slack issues them. */
export const SLACK_BOT_TOKEN_PATTERN = /^xoxb-[A-Za-z0-9-]{10,250}$/u;
export const SLACK_APP_TOKEN_PATTERN = /^xapp-[A-Za-z0-9-]{10,250}$/u;
export const SLACK_ID_PATTERN = /^[A-Z0-9]{2,40}$/u;

/** One Slack app the user made, in one workspace, and the Bot that answers as it. */
export type SlackAppView = {
  /** Slack's app id (A…). */
  id: string;
  teamId: string;
  teamName: string;
  /** The app's bot user in the workspace, as people mention it. */
  botUserId: string;
  botName: string;
  /** The Moshi Bot that answers as this app; null: none, and the socket stays closed. */
  botId: string | null;
  botLabel: string | null;
  /** The user's own Slack account in this workspace: what they write counts as theirs. */
  owner: { userId: string; name: string | null } | null;
  /** A code the user sends the app in a DM so Moshi knows their Slack account; shown while waiting. */
  pairing: { code: string; expiresAt: number } | null;
  state: ChatConnectionState;
  lastError: string | null;
  connectedAt: number | null;
  addedAt: number;
};

/**
 * The app manifest the setup pastes into Slack's “Create New App › From a manifest”: a bot user with
 * the Bot's name, Socket Mode, the events Moshi reads (DMs, mentions, replies in threads it answers)
 * and interactivity for the Resume button. No request URL: Socket Mode needs none.
 */
export function slackAppManifest(botName: string): Record<string, unknown> {
  const name = botName.trim().slice(0, 35) || "Moshi Bot";
  return {
    display_information: { name, description: "A Moshi Hub Bot: answers DMs and mentions from this Mac.", background_color: "#2c2d30" },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name, always_online: false },
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read", "chat:write", "im:history", "im:read", "im:write", "mpim:history",
          "channels:history", "groups:history", "channels:read", "groups:read", "users:read",
        ],
      },
    },
    settings: {
      event_subscriptions: { bot_events: ["app_mention", "message.im", "message.mpim", "message.channels", "message.groups"] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

// ---- Discord -------------------------------------------------------------------------------------

/** A bot token as the Developer Portal shows it: three dot-separated parts. */
export const DISCORD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,100}\.[A-Za-z0-9_-]{4,20}\.[A-Za-z0-9_-]{20,100}$/u;
export const DISCORD_ID_PATTERN = /^\d{15,22}$/u;

/** Guilds, guild messages, DMs and message content (privileged: turned on in the Developer Portal). */
export const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
/** View channels, send messages, send in threads, create public threads, read history. */
export const DISCORD_PERMISSIONS = (1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 35n) | (1n << 16n);

/** Where the user adds the bot to a server: Discord's own authorize page, with the bot scope and the permissions above. */
export function discordInviteUrl(applicationId: string): string | null {
  if (!DISCORD_ID_PATTERN.test(applicationId)) return null;
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=${DISCORD_PERMISSIONS.toString()}`;
}

export type DiscordChannelView = { id: string; name: string; guildId: string; guildName: string };

/** One Discord application's bot, the Bot that answers as it, and the channels where a mention wakes it. */
export type DiscordBotView = {
  /** The application id. */
  id: string;
  botUserId: string;
  username: string;
  botId: string | null;
  botLabel: string | null;
  /** The application's owner (or its team's owner): what they write counts as the user's. */
  owner: { userId: string; name: string | null } | null;
  /** Whether the Developer Portal lets the bot read message content. */
  messageContent: boolean;
  /** Channel ids where a mention wakes the Bot (DMs always do). Threads under them count. */
  channels: string[];
  /** The text channels Moshi last read from the servers the bot is in, for choosing. */
  known: DiscordChannelView[];
  inviteUrl: string | null;
  state: ChatConnectionState;
  lastError: string | null;
  connectedAt: number | null;
  addedAt: number;
};

// ---- Linear --------------------------------------------------------------------------------------

/** A personal API key as Linear issues it. */
export const LINEAR_KEY_PATTERN = /^lin_api_[A-Za-z0-9]{20,100}$/u;

export type LinearPersonView = { id: string; name: string; displayName: string };
export type LinearTeamView = { id: string; key: string; name: string };

/** One Linear workspace, through a personal API key of the user's. */
export type LinearAccountView = {
  /** The organization id. */
  id: string;
  name: string;
  urlKey: string;
  /** Whose key it is: what they write is the user's own. */
  viewer: LinearPersonView;
  teams: LinearTeamView[];
  people: LinearPersonView[];
  lastPollAt: number | null;
  lastError: string | null;
  addedAt: number;
};

/** How one Bot follows Linear. */
export type BotLinearSettings = {
  botId: string;
  /** The workspace; null: the Bot doesn't follow Linear. */
  accountId: string | null;
  /** Issues assigned to this person, and comments mentioning them, wake the Bot. */
  userId: string | null;
  /** Only these teams; empty: every team. */
  teamIds: string[];
  /** Post the Bot's reply back as a comment on the issue. Off by default. */
  replies: boolean;
};

export function defaultBotLinearSettings(botId: string): BotLinearSettings {
  return { botId, accountId: null, userId: null, teamIds: [], replies: false };
}

// ---- Linked threads (Orca's external-conversation links) ------------------------------------------

/** Idle: the last turn ended. Working: a turn is under way. Failed: the last turn failed (Resume offered). Held: waiting for an access request. */
export const CHAT_THREAD_STATES = ["idle", "working", "failed", "held"] as const;
export type ChatThreadState = (typeof CHAT_THREAD_STATES)[number];

/** A Slack thread, Discord thread or DM, or Linear issue, bound to one Bot's chat. */
export type ChatThreadView = {
  id: string;
  source: ChatSource;
  connectionId: string;
  botId: string;
  botName: string | null;
  conversationId: string;
  /** Where it is, as people name it: “#general”, “私信 · Dana”, “ENG-42”. */
  place: string;
  /** From the message that started it. */
  title: string;
  url: string | null;
  state: ChatThreadState;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

/** What 设置 › 连接器 shows of the chat connectors. */
export type ChatConnectorsOverview = {
  /** The Bots a connection can answer as. */
  bots: Array<{ id: string; name: string }>;
  slack: SlackAppView[];
  discord: DiscordBotView[];
  linear: LinearAccountView[];
  threads: ChatThreadView[];
};

/** What a Bot's 连接器 tab shows: every connection (to choose from) and its own threads and Linear settings. */
export type BotChatConnectorsView = ChatConnectorsOverview & {
  botId: string;
  linearSettings: BotLinearSettings;
};

export const chatConnectorChannels = {
  /** → `ChatConnectorsOverview`. */
  overview: "chat-connectors:overview",
  /** `{ botId }` → `BotChatConnectorsView`. */
  bot: "chat-connectors:bot",
  /** `{ botToken, appToken, botId? }`: checks both with Slack, keeps them in the Keychain → `SlackAppView`. The tokens never come back. */
  slackSave: "chat-connectors:slack-save",
  /** `{ id }`. */
  slackRemove: "chat-connectors:slack-remove",
  /** `{ id, botId }` (null: none) → `SlackAppView`. */
  slackAssign: "chat-connectors:slack-assign",
  /** `{ id }` → `SlackAppView` with a pairing code to DM the app; `{ id, clear: true }` forgets the owner. */
  slackOwner: "chat-connectors:slack-owner",
  /** `{ token, botId? }` → `DiscordBotView`. */
  discordSave: "chat-connectors:discord-save",
  discordRemove: "chat-connectors:discord-remove",
  /** `{ id, botId }` → `DiscordBotView`. */
  discordAssign: "chat-connectors:discord-assign",
  /** `{ id }`: reads the servers' text channels again → `DiscordBotView`. */
  discordRefresh: "chat-connectors:discord-refresh",
  /** `{ id, channels: string[] }` → `DiscordBotView`. */
  discordChannels: "chat-connectors:discord-channels",
  /** `{ apiKey }` → `LinearAccountView`. */
  linearSave: "chat-connectors:linear-save",
  linearRemove: "chat-connectors:linear-remove",
  /** `{ id }`: reads teams and people again → `LinearAccountView`. */
  linearRefresh: "chat-connectors:linear-refresh",
  /** `{ botId, accountId?, userId?, teamIds?, replies? }` → `BotLinearSettings`. */
  botLinearSet: "chat-connectors:bot-linear-set",
  /** `{ threadId }`: the failed turn again, as the thread's Resume does. */
  threadResume: "chat-connectors:thread-resume",
  /** `{ threadId }`: forgets the link; the next message starts a new one. */
  threadUnlink: "chat-connectors:thread-unlink",
} as const;
