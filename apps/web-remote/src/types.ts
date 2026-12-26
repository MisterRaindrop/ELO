export type ThemeMode = "dark" | "light";

export type NavTab = "inbox" | "sessions" | "approvals" | "settings";

export type StreamState = "connecting" | "live" | "reconnecting" | "offline";

export interface HealthResponse {
  protocol: number;
}

export interface PairRequest {
  code: string;
  name: string;
}

export interface PairResponse {
  token: string;
  deviceId: string;
  name: string;
  protocol: number;
  expiresAt: number;
  relayAccessToken?: string;
  macFingerprint?: string;
}

export interface SavedSession {
  serverUrl: string;
  token: string;
  deviceId: string;
  deviceName: string;
  protocol: number;
  expiresAt: number;
}

export interface SyncStamp {
  instanceID: string;
  revision: number;
}

export interface WorkspaceSnapshot {
  hosts: HostRecord[];
  sessions: SessionRecord[];
  stages?: Array<{ id: string; title: string; color: string }>;
  tasks?: Array<Record<string, unknown>>;
  bots?: Array<{
    id: string;
    name: string;
    symbol?: string;
    responsibility?: string;
    runHostID?: string;
    hostIDs?: string[];
  }>;
  messages?: Array<{
    id?: string;
    conversationId?: string;
    botID?: string;
    author: "user" | "bot" | "system";
    text: string;
    createdAt: number;
  }>;
  conversations?: Array<Record<string, unknown>>;
  autopilotTasks?: Array<Record<string, unknown>>;
}

export interface SnapshotResponse {
  workspace: WorkspaceSnapshot;
  sync: SyncStamp;
  name: string;
  version: string;
  protocol: number;
  capabilities: string[];
  directEndpoints?: Array<{
    url: string;
    fingerprint: string;
    kind: "lan" | "tailscale";
  }>;
}

export interface CommandResponse<T = unknown> {
  result: T;
  workspace?: WorkspaceSnapshot;
  sync?: SyncStamp;
}

export interface ServerInfo {
  mode: string;
  version: string;
  domains: string[];
  uptimeMs: number;
}

export interface HostRecord {
  id: string;
  name: string;
  kind: string;
  address: string;
  username: string;
  port: number;
  isLocal: boolean;
  online: boolean;
}

export interface SessionRecord {
  id: string;
  name: string;
  kind: string;
  agentType?: string;
  state: string;
  hostID: string;
  directory: string;
  remoteSessionID?: string;
  eventId?: string;
  updatedAt?: number;
  lastActivityAt?: string;
}

export interface WorktreeEntry {
  path: string;
  head?: string | null;
  branch?: string | null;
  main: boolean;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockReason?: string | null;
  prunable: boolean;
  pruneReason?: string | null;
}

export interface WorktreeStatus {
  dirty: boolean;
  upstream?: string | null;
  ahead?: number | null;
  behind?: number | null;
}

export interface RepositoryOverview {
  commonDir: string;
  directories: Record<string, string>;
  worktrees: WorktreeEntry[];
  status: Record<string, WorktreeStatus>;
}

export type InboxBucket = "inbox" | "working" | "settled";

export interface InboxItem {
  threadKey: string;
  eventId: string;
  source: "bot" | "session" | string;
  state: string;
  timestamp: number;
  unread: boolean;
  bell: boolean;
  archived: boolean;
  bucket: InboxBucket;
  priority: number;
  actions: string[];
  hostId?: string;
  title?: string;
  detail?: string;
  executionId?: string;
  botConversationId?: string;
  sessionId?: string;
  directory?: string;
  agentType?: string;
}

export interface InboxResponse {
  items: InboxItem[];
  badgeCount: number;
  updatedAt: string;
  aiSummaryEnabled: boolean;
}

export type InboxActionKind =
  | "markRead"
  | "markUnread"
  | "archive"
  | "unarchive"
  | "markAllRead"
  | "archiveAll";

export interface InboxActionInput {
  action: InboxActionKind;
  threadKey?: string;
  eventId?: string;
  hostId?: string;
  items?: Array<{ threadKey: string; eventId: string }>;
}

export interface ApprovalRequest {
  id: string;
  threadId: string;
  turnId: string;
  method: string;
  details: unknown;
  decisions: string[];
  expiresAtMs: number;
  state: string;
}

export interface SecretRequestItem {
  id: string;
  name: string;
  label: string;
  callerLabel: string;
  delivery: string;
  ttlSeconds: number;
  createdAt: string;
  expiresAt: string;
  savedKeychainAvailable: boolean;
  reason?: string;
  envVar?: string;
}

export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  reasoning: number;
  total: number;
}

export interface UsageTotals {
  tokens: UsageTokens;
  requests: number;
  pricedRequests: number;
  costUsd?: number | null;
}

export interface ProviderQuota {
  provider: string;
  status: string;
  windows: Array<Record<string, unknown>>;
  accounts: Array<Record<string, unknown>>;
  usage?: UsageTotals | null;
}

export interface UsageReport {
  daily: Array<{ day: string; provider: string; model: string } & UsageTotals>;
  byModel: Array<{ provider: string; model: string } & UsageTotals>;
  byProvider: Record<string, UsageTotals>;
  totals: UsageTotals;
  skippedLines: number;
  unreadableFiles: number;
}

export interface UsageResponse {
  providers: ProviderQuota[];
  report: UsageReport;
}

export interface WireEvent {
  id?: number;
  type: "hello" | "ping" | "workspace" | "bot" | "daily-chat" | string;
  chatId?: string;
  revision?: number;
  ts?: number;
}

export interface GuestThreadMessage {
  id: string;
  author: "user" | "assistant" | "bot" | string;
  text: string;
  createdAt?: number | null;
}

export interface GuestThreadResponse {
  threadId: string;
  title: string;
  messages: GuestThreadMessage[];
  expiresAt: number;
  pendingCount: number;
}

export interface GuestAttachmentInput {
  name: string;
  sizeBytes: number;
  mimeType?: string;
}

export interface GuestMessageSubmission {
  authorName?: string;
  text: string;
  attachments?: GuestAttachmentInput[];
}

export interface GuestPendingMessageResponse {
  id: string;
  linkId: string;
  threadId: string;
  authorName?: string;
  text: string;
  attachments: GuestAttachmentInput[];
  receivedAt: number;
  status: "pending" | "approved" | "dismissed";
}
