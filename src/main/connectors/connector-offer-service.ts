import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BotMessageMeta } from "../../shared/bot-contracts";
import {
  buildGitLabPatDeepLink, detectLookalikeHost, extractForgeLinksFromMessage,
  forgeInstanceId, gitLabPatScopes, type ForgeSubject,
} from "./forge-subject";
import type { GitHubCli } from "./github-cli";
import type { GitLabClient } from "./gitlab-client";

export type ConnectorOffer = Extract<BotMessageMeta, { kind: "connector_offer" }>;
type SourceMessage = { principalId: string; botId: string; conversationId: string; sourceMessageId: string };
type OfferRef = { offerId: string; principalId: string };
type NativeConfirmation = OfferRef & { hostTrusted?: boolean };
type DetectedAccount = {
  provider?: ForgeSubject["provider"];
  host: string;
  user: string;
  baseUrl?: string;
  source?: "keyring" | "glab" | "env";
  scopes?: readonly string[];
};

/** Trusted runtime input. Only sourceMessageId and linkIndex are selected by the tool. */
export interface CreateConnectorOffer extends SourceMessage {
  principalKind: string;
  source: string;
  sourceMessageText: string;
  linkIndex: number;
  writeAccess?: boolean;
  knownHosts?: readonly string[];
  detectedCliAccounts?: readonly DetectedAccount[];
}

export class ConnectorHostUntrustedError extends Error {
  readonly name = "ConnectorHostUntrustedError";
  readonly code = "CONNECTOR_HOST_UNTRUSTED";
  constructor() {
    super("请先在 Moshi 中确认信任该主机及完整实例地址。");
  }
}

export class ConnectorOfferInvalidError extends Error {
  readonly name = "ConnectorOfferInvalidError";
  readonly code = "CONNECTOR_OFFER_INVALID";
  constructor() {
    super("连接请求无效、已过期或已处理。");
  }
}

export interface DeviceFlowOptions {
  host: string;
  signal?: AbortSignal;
  onCode(code: string): void;
}

export interface StreamingDeviceFlowRunner {
  run(options: DeviceFlowOptions): Promise<void>;
}

function normalizeGitHubHost(host: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*(?::\d{1,5})?$/u.test(host) || !forgeInstanceId(host)) {
    throw new Error("GitHub 主机名无效。");
  }
  return new URL(`https://${host}`).host;
}

/** Bind to verifyGitHubAccount. GitHubCli's account wrapper keeps the token inside the child. */
export function gitHubAccountVerifier(cli: Pick<GitHubCli, "run">) {
  return async (host: string, user: string) => {
    const account = { host: normalizeGitHubHost(host), user };
    const result = await cli.run(["api", "--hostname", account.host, "user", "--jq", ".login"], { account });
    if (result.exitCode !== 0 || result.truncated || result.stdout.trim().toLowerCase() !== user.toLowerCase()) {
      throw new Error("GitHub 账号校验失败。");
    }
    return { username: user };
  };
}

function deviceFlowError(): Error {
  return new Error("GitHub CLI 登录失败，请检查 gh 和系统钥匙串。");
}

function keyringError(): Error {
  return new Error("无法确认系统钥匙串安全可用，gh 可能将凭据写入明文配置。已拒绝接入。");
}

/** Only a device code crosses the native UI boundary. Never forward gh output or spawn errors. */
export class DefaultStreamingDeviceFlowRunner implements StreamingDeviceFlowRunner {
  constructor(private readonly keyringAvailable: () => boolean | Promise<boolean> = () => false) {}

  async run({ host, signal, onCode }: DeviceFlowOptions): Promise<void> {
    const normalizedHost = normalizeGitHubHost(host);
    const aborted = () => new DOMException("GitHub 登录已取消。", "AbortError");
    if (signal?.aborted) throw aborted();
    let secure: boolean;
    try {
      secure = await this.keyringAvailable();
    } catch {
      throw keyringError();
    }
    if (secure !== true) throw keyringError();
    if (signal?.aborted) throw aborted();

    // Do not let an environment login, debug output or a host override change this login.
    const env: NodeJS.ProcessEnv = { NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };
    for (const key of ["PATH", "HOME", "USER", "TMPDIR", "LANG", "GH_CONFIG_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS",
      "DISPLAY", "WAYLAND_DISPLAY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    return new Promise<void>((resolve, reject) => {
      const child = spawn("gh", ["auth", "login", "--web", `--hostname=${normalizedHost}`], {
        shell: false, stdio: ["ignore", "pipe", "pipe"], env, signal,
      });
      let emitted = false;
      let failed = false;
      for (const stream of [child.stdout, child.stderr]) {
        let tail = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          if (failed || signal?.aborted) return;
          const text = (tail + chunk).replace(/\x1b\[[0-9;]*m/gu, "");
          tail = text.slice(-128);
          if (/plain\s*text|insecure storage/iu.test(text)) {
            failed = true;
            child.kill();
            reject(keyringError());
            return;
          }
          if (emitted) return;
          const code = /\b[Cc]ode:\s*([A-Z0-9]{4}-?[A-Z0-9]{4})\b|^[ \t]*([A-Z0-9]{4}-[A-Z0-9]{4})[ \t]*$/mu.exec(text);
          if (!code) return;
          emitted = true;
          try {
            onCode(code[1] ?? code[2]);
          } catch {
            failed = true;
            child.kill();
            reject(deviceFlowError());
          }
        });
      }
      child.once("error", () => reject(signal?.aborted ? aborted() : deviceFlowError()));
      child.once("close", (status) => {
        if (signal?.aborted) reject(aborted());
        else if (status !== 0 || !emitted) reject(deviceFlowError());
        else resolve();
      });
    });
  }
}

interface TurnSnapshot {
  turnId: string;
  sessionId: string;
  grantEpoch: number;
  sessionEpoch: number;
  expectedHeadSha?: string | null;
}

export interface ConnectorOfferServiceOptions {
  db: DatabaseSync;
  now?: () => number;
  ttlMs?: number;
  /** Resolve only a live, retryable turn from trusted runtime state, including the current head. */
  resolveTurn?: (ref: SourceMessage) => TurnSnapshot | undefined;
  /** GitLabClient.saveHost bound to the native connector Keychain. */
  saveGitLabHost?: (webBaseUrl: string, token: string) => Promise<{ username: string | null }>;
  /** Run gh api user as the selected account via GitHubCli.run(..., { account }). */
  verifyGitHubAccount?: (host: string, user: string) => Promise<{ username: string }>;
  gitLabClient?: Pick<GitLabClient, "readAccounts">;
  deviceFlowRunner?: StreamingDeviceFlowRunner;
}

/** Non-secret scope request snapshot. The schema has no separate trust/account columns. */
interface ScopeRequest {
  scopes: string[];
  firstTimeHost: boolean;
  cliUser?: string;
  sessionEpoch?: number;
  expectedHeadSha?: string | null;
  connecting?: boolean;
}

interface Intent {
  offer_id: string;
  principal_id: string;
  turn_id: string | null;
  session_id: string | null;
  original_grant_epoch: number;
  bot_id: string;
  conversation_id: string;
  source_message_id: string;
  source_link_index: number;
  provider: ForgeSubject["provider"];
  instance_id: string;
  requested_scopes_json: string;
  state: "pending" | "connected";
}

function matchesAccount(account: DetectedAccount, subject: ForgeSubject): boolean {
  if (account.source === "env" || (account.provider && account.provider !== subject.provider)) return false;
  if (account.source === "glab" && subject.provider !== "gitlab") return false;
  if (account.source === "keyring" && subject.provider !== "github") return false;
  if (!/^[\w][\w.-]{0,254}$/u.test(account.user)) return false;
  if (forgeInstanceId(account.host) !== new URL(subject.webBaseUrl).origin) return false;
  return forgeInstanceId(account.baseUrl ?? account.host) === subject.instanceId;
}

export class ConnectorOfferService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly options: ConnectorOfferServiceOptions) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
  }

  createOffer(input: CreateConnectorOffer): ConnectorOffer | { kind: "escalate_needs_you"; subject: ForgeSubject } {
    const owner = input.principalKind === "owner" && (input.source === "app" || input.source === "mobile");
    const knownHosts = owner ? input.knownHosts ?? [] : [];
    if (!Number.isSafeInteger(input.linkIndex) || input.linkIndex < 0) throw new ConnectorOfferInvalidError();
    // An offline glab installation path can disambiguate a subgroup, but cannot confer trust.
    const accounts = owner ? input.detectedCliAccounts ?? [] : [];
    const cliBases = accounts.flatMap((account) =>
      account.baseUrl && account.source !== "env" && account.provider !== "github" ? [account.baseUrl] : []);
    const subject = extractForgeLinksFromMessage(input.sourceMessageText, [...knownHosts, ...cliBases])[input.linkIndex];
    if (!subject) throw new ConnectorOfferInvalidError();
    if (!owner) return { kind: "escalate_needs_you", subject };

    const { principalId, botId, conversationId, sourceMessageId } = input;
    if (![principalId, botId, conversationId, sourceMessageId].every((id) => typeof id === "string" && id.trim())) {
      throw new ConnectorOfferInvalidError();
    }
    const turn = this.options.resolveTurn?.({ principalId, botId, conversationId, sourceMessageId });
    if (this.options.resolveTurn && !turn) throw new ConnectorOfferInvalidError();
    const { instanceId, provider, repositoryPath, number, webBaseUrl } = subject;
    const hostDisplay = new URL(webBaseUrl).host;
    const firstTimeHost = !knownHosts.some((entry) => forgeInstanceId(entry) === instanceId);
    const lookalikeWarning = detectLookalikeHost(subject.host, knownHosts);
    const cli = accounts.find((account) => matchesAccount(account, subject));
    const scopes = provider === "gitlab" ? gitLabPatScopes(input.writeAccess) : [...(cli?.scopes ?? [])];
    const request: ScopeRequest = {
      scopes, firstTimeHost, cliUser: cli?.user, sessionEpoch: turn?.sessionEpoch, expectedHeadSha: turn?.expectedHeadSha,
    };
    const offerId = randomUUID();
    const now = this.now();
    const expiresAt = now + (this.options.ttlMs ?? 15 * 60_000);
    // One outstanding card per turn. Without a turn binding only manual retry of this message is possible.
    const inserted = this.db.prepare(`
      INSERT INTO pending_connector_intents (
        offer_id, turn_id, session_id, principal_id, bot_id, conversation_id, source_message_id, source_link_index,
        provider, instance_id, subject_key, original_grant_epoch, requested_scopes_json, state, expires_at, created_at, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM pending_connector_intents WHERE state IN ('pending', 'connected') AND expires_at > ?
        AND (turn_id = ? OR (bot_id = ? AND conversation_id = ? AND source_message_id = ?))
      )`).run(
      offerId, turn?.turnId ?? null, turn?.sessionId ?? null, principalId, botId, conversationId, sourceMessageId, input.linkIndex,
      provider, instanceId, subject.subjectKey, turn?.grantEpoch ?? 1, JSON.stringify(request), expiresAt, now, now,
      now, turn?.turnId ?? null, botId, conversationId, sourceMessageId,
    );
    if (!inserted.changes) throw new ConnectorOfferInvalidError();

    return {
      kind: "connector_offer", offerId, provider, instanceId, hostDisplay, webBaseUrl, subjectUrl: subject.url,
      repositoryPath, number, firstTimeHost, scopes, state: "open", sourceMessageId,
      ...(lookalikeWarning && { lookalikeWarning }),
      ...(cli && { detectedCliAccount: { user: cli.user, host: hostDisplay } }),
      ...(provider === "gitlab" && { patDeepLink: buildGitLabPatDeepLink(webBaseUrl, { writeAccess: input.writeAccess }) }),
    };
  }

  private intent({ offerId, principalId }: OfferRef, state: Intent["state"]): Intent {
    if (typeof offerId !== "string" || typeof principalId !== "string") throw new ConnectorOfferInvalidError();
    const row = this.db.prepare(`SELECT * FROM pending_connector_intents
      WHERE offer_id = ? AND principal_id = ? AND state = ? AND expires_at > ?`)
      .get(offerId, principalId, state, this.now()) as unknown as Intent | undefined;
    if (!row) throw new ConnectorOfferInvalidError();
    return row;
  }

  private checkTurn(row: Intent, request: ScopeRequest): void {
    if (row.turn_id === null) return;
    const live = this.options.resolveTurn?.({
      principalId: row.principal_id, botId: row.bot_id, conversationId: row.conversation_id, sourceMessageId: row.source_message_id,
    });
    if (!live || live.turnId !== row.turn_id || live.sessionId !== row.session_id || live.grantEpoch !== row.original_grant_epoch
      || live.sessionEpoch !== request.sessionEpoch || (live.expectedHeadSha ?? null) !== (request.expectedHeadSha ?? null)) {
      throw new ConnectorOfferInvalidError();
    }
  }

  private cas(row: Intent, next: "pending" | "connected" | "consumed" | "cancelled", json = row.requested_scopes_json): void {
    const now = this.now();
    const result = this.db.prepare(`UPDATE pending_connector_intents SET state = ?, updated_at = ?, requested_scopes_json = ?
      WHERE offer_id = ? AND principal_id = ? AND state = ? AND expires_at > ? AND requested_scopes_json = ?`)
      .run(next, now, json, row.offer_id, row.principal_id, row.state, now, row.requested_scopes_json);
    if (result.changes !== 1) throw new ConnectorOfferInvalidError();
  }

  private async connect(
    ref: NativeConfirmation,
    authenticate: (row: Intent, request: ScopeRequest) => Promise<string | null>,
  ) {
    const row = this.intent(ref, "pending");
    const request: ScopeRequest = JSON.parse(row.requested_scopes_json);
    if (request.connecting) throw new ConnectorOfferInvalidError();
    if (request.firstTimeHost !== false && ref.hostTrusted !== true) throw new ConnectorHostUntrustedError();
    this.checkTurn(row, request);
    // Claim before any network/Keychain work, even across DB connections. Never hold a transaction over await.
    const claimed = { ...row, requested_scopes_json: JSON.stringify({ ...request, connecting: true }) };
    this.cas(row, "pending", claimed.requested_scopes_json);
    let username: string | null;
    try {
      username = await authenticate(row, request);
      this.checkTurn(row, request);
    } catch (error) {
      this.cas(claimed, "pending", row.requested_scopes_json);
      throw error;
    }
    this.cas(claimed, "connected", row.requested_scopes_json);
    return { connected: true as const, instanceId: row.instance_id, username, offerId: row.offer_id };
  }

  submitGitLabPat(input: NativeConfirmation & { token: string }) {
    return this.connect(input, async (row) => {
      if (row.provider !== "gitlab" || !this.options.saveGitLabHost) throw new ConnectorOfferInvalidError();
      const token = typeof input.token === "string" ? input.token.trim() : "";
      if (!token || token.length > 500 || /\s/u.test(token)) throw new Error("GitLab 访问令牌格式无效。");
      try {
        const { username } = await this.options.saveGitLabHost(row.instance_id, token);
        // An untrusted /user response can reflect a credential even in a successful response.
        return typeof username === "string" && !username.includes(token) ? username : null;
      } catch {
        throw new Error("GitLab 连接失败，请检查访问令牌和系统钥匙串。");
      }
    });
  }

  adoptDetectedCli(input: NativeConfirmation) {
    return this.connect(input, async (row, { cliUser }) => {
      if (!cliUser) throw new ConnectorOfferInvalidError();
      const host = new URL(row.instance_id).host;
      try {
        if (row.provider === "github") {
          const verified = await this.options.verifyGitHubAccount?.(host, cliUser);
          if (verified?.username.toLowerCase() === cliUser.toLowerCase()) return cliUser;
        } else {
          // Only GitLabClient performs HTTPS /user verification, never a glab network subcommand.
          const verified = await this.options.gitLabClient?.readAccounts();
          if (verified?.accounts.some((account) => account.source === "glab" && account.user === cliUser
            && forgeInstanceId(account.baseUrl) === row.instance_id && account.host.toLowerCase() === host)) return cliUser;
        }
      } catch {
        // The CLI and server errors may include private output.
      }
      throw new Error("无法验证该实例上的 CLI 账号。");
    });
  }

  runGitHubDeviceFlow(input: NativeConfirmation & Omit<DeviceFlowOptions, "host">) {
    return this.connect(input, async (row) => {
      if (row.provider !== "github" || !this.options.deviceFlowRunner) throw new ConnectorOfferInvalidError();
      await this.options.deviceFlowRunner.run({
        host: new URL(row.instance_id).host, onCode: input.onCode, signal: input.signal,
      });
      return null;
    });
  }

  consumeForRetry(ref: OfferRef) {
    const row = this.intent(ref, "connected");
    this.checkTurn(row, JSON.parse(row.requested_scopes_json));
    this.cas(row, "consumed");
    // This receipt only identifies the original message. The runtime must re-authorize any retry.
    return {
      consumed: true as const, offerId: row.offer_id, botId: row.bot_id, conversationId: row.conversation_id,
      sourceMessageId: row.source_message_id, linkIndex: row.source_link_index,
    };
  }

  dismissOffer(ref: OfferRef) {
    this.cas(this.intent(ref, "pending"), "cancelled");
    return { dismissed: true as const, offerId: ref.offerId };
  }
}
