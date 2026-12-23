// GitLab over its REST API with a token per host (gitlab.com or self-hosted, e.g.
// https://gitlab.example.com or https://example.com/gitlab). Saved tokens are checked with GitLab
// when added and kept only in the macOS Keychain; glab-sourced tokens are discovered offline from
// local glab config/keyring, verified via controlled `/user` requests, and cached briefly in memory.
// Tokens never appear in a file, a log, an error, the database, the window or the phone.
//
// ALL GitLab HTTP requests (Keychain PAT, glab discovery `/user`, and MR calls) go through
// `fetch(..., { redirect: "error" })` and never follow redirects (so a token header can never leak
// to another origin or downgrade to HTTP), enforce https:-only base URLs, time out, and read
// at most 2 MiB of JSON. Traces retain only the last 64 KiB. Moshi never rotates glab's refresh_token.
//
// What it reads: a merge request's live state for an item's chip, and what the event poller compares
// (state, notes, the head pipeline). The one write is a Bot's reply posted as an MR note.
import {
  forgeLogin,
  normalizeGitLabBaseUrl,
  type GitLabAccountView,
  type GitLabConnectorView,
  type GitLabHostView,
} from "../../shared/bot-connectors";
import { parseMergeRequestRef, type BotItemPullRequestRead, type BotItemPullRequestState } from "../../shared/bot-items";
import type { ConnectorStore, GitLabHostRow } from "./ConnectorStore";
import type { ForgeComment, ForgeSnapshot } from "./forge-snapshot";
import type { GitLabAuthCredential, GitLabCli } from "./gitlab-cli";
import type { GitLabBranchReview } from "../../shared/git-actions";
import { sliceCheckLogTail } from "../../shared/orca/source-control/pr-checks";
import { readGitLabBranchReview } from "./gitlab-branch-review";

const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TRACE_TAIL_BYTES = 64 * 1024;
const TOKEN_CACHE_MS = 5 * 60_000;
/** GitLab's note limit is 1,000,000 characters; a reply is kept far below it. */
export const GITLAB_NOTE_MAX = 60_000;

export interface GitLabKeychain {
  setSecret(reference: string, secret: string): Promise<void>;
  getSecret(reference: string): Promise<string | null>;
  deleteSecret(reference: string): Promise<boolean>;
}

export interface GitLabClientOptions {
  store: ConnectorStore;
  keychain: GitLabKeychain;
  /** The Keychain reference for a base URL's token. */
  tokenReference(baseUrl: string): string;
  /** Local glab CLI for offline discovery + credential lookup when no Keychain token is saved for a host. */
  glab?: Pick<GitLabCli, "discover" | "tokenFor">;
  fetch?: typeof fetch;
  now?: () => number;
}

/** A GitLab failure in plain words, never carrying the token. */
export class GitLabError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "GitLabError";
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function time(value: unknown): number {
  const at = Date.parse(text(value));
  return Number.isFinite(at) ? at : 0;
}

function author(value: unknown): ForgeComment["author"] {
  const user = record(value);
  const login = forgeLogin(text(user.username));
  if (!login) return null;
  const name = text(user.name).trim();
  return { login, ...(name ? { name: name.slice(0, 100) } : {}) };
}

/** A merge request as GitLab returned it, with its approvals, as an item's chip shows it. */
export function mergeRequestState(mr: unknown, approvals: unknown, checkedAt: number): BotItemPullRequestState {
  const value = record(mr);
  const state = text(value.state);
  const draft = value.draft === true || value.work_in_progress === true;
  const pipeline = text(record(value.head_pipeline).status);
  const checks = ["failed", "canceled"].includes(pipeline) ? "failure"
    : ["success"].includes(pipeline) ? "success"
      : pipeline && !["skipped", "manual"].includes(pipeline) ? "pending" : "none";
  const approval = record(approvals);
  const detailed = text(value.detailed_merge_status);
  const review = detailed === "requested_changes" ? "changes_requested"
    : approval.approved === true && Number(approval.approvals_left ?? 0) === 0 && Array.isArray(approval.approved_by) && approval.approved_by.length > 0 ? "approved"
      : Number(approval.approvals_left ?? 0) > 0 ? "review_required" : null;
  return {
    url: text(value.web_url),
    number: Number(value.iid),
    title: text(value.title),
    state: state === "merged" ? "merged" : state === "closed" || state === "locked" ? "closed" : draft ? "draft" : "open",
    checks,
    review,
    checkedAt,
  };
}

export class GitLabClient {
  private readonly tokens = new Map<string, { token: string; at: number }>();
  private readonly glabTokens = new Map<string, { cred: GitLabAuthCredential; at: number }>();
  private readonly loadingGlabTokens = new Map<string, { generation: number; promise: Promise<GitLabAuthCredential> }>();
  /** Web base URLs (`https://<host>[/<subfolder>]`) when `api_host` differs from `host`. */
  private readonly glabWebBases = new Map<string, string>();
  private glabTokenGeneration = 0;
  private cliStatus: GitLabConnectorView = { glabAvailable: false, accounts: [], error: null, checkedAt: null };
  private readingAccounts?: Promise<GitLabConnectorView>;

  constructor(private readonly options: GitLabClientOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private invalidateGlabTokens(host?: string): void {
    this.glabTokenGeneration += 1;
    if (host !== undefined) {
      const key = host.toLowerCase();
      this.glabTokens.delete(key);
      this.loadingGlabTokens.delete(key);
      return;
    }
    this.glabTokens.clear();
    this.loadingGlabTokens.clear();
  }

  cliView(): GitLabConnectorView {
    return { ...this.cliStatus, accounts: [...this.cliStatus.accounts] };
  }

  /**
   * Discovers glab hosts offline and validates each discovered token via our controlled
   * `GET /user` call (`redirect: "error"`, https-only, capped). Deduped while in flight.
   */
  readAccounts(): Promise<GitLabConnectorView> {
    if (!this.options.glab) {
      return Promise.resolve({ glabAvailable: false, accounts: [], error: null, checkedAt: null });
    }
    const glab = this.options.glab;
    this.readingAccounts ??= (async (): Promise<GitLabConnectorView> => {
      this.invalidateGlabTokens();
      const startGeneration = this.glabTokenGeneration;
      const discovery = await glab.discover();

      const verified: Array<{ account: GitLabAccountView; webBaseUrl?: string; cred: GitLabAuthCredential }> = [];
      let expiredOAuth = false;
      for (const entry of discovery.hosts) {
        let userPayload: unknown;
        try {
          userPayload = await this.call(entry.baseUrl, entry.credential, "GET", "/user");
        } catch (error) {
          if (error instanceof GitLabError && error.status === 401 && entry.credential.kind === "bearer") {
            expiredOAuth = true;
          }
          continue;
        }
        const username = text(record(userPayload).username).trim() || entry.user?.trim() || "";
        if (!username) continue;
        verified.push({
          account: {
            host: entry.host,
            baseUrl: entry.baseUrl,
            user: username,
            active: true,
            source: entry.source,
          },
          ...(entry.webBaseUrl ? { webBaseUrl: entry.webBaseUrl } : {}),
          cred: entry.credential,
        });
      }

      const stillCurrent = startGeneration === this.glabTokenGeneration;
      // Bump generation again at commit so any `tokenFor()` started while discovery was in flight
      // cannot write a stale credential into the newly committed cache.
      this.invalidateGlabTokens();
      const checkedAt = this.now();
      const accounts = verified.map((item) => item.account);
      this.glabWebBases.clear();
      for (const item of verified) {
        if (item.webBaseUrl && item.webBaseUrl.toLowerCase() !== item.account.baseUrl.toLowerCase()) {
          this.glabWebBases.set(item.account.host.toLowerCase(), item.webBaseUrl);
        }
      }
      if (stillCurrent) {
        for (const item of verified) {
          this.glabTokens.set(item.account.host.toLowerCase(), { cred: item.cred, at: checkedAt });
        }
      }

      const error = accounts.length > 0
        ? null
        : !discovery.glabAvailable
          ? discovery.error ?? "这台 Mac 上没有安装 GitLab CLI（glab）。装好后运行 glab auth login。"
          : expiredOAuth
            ? "glab 的 OAuth 登录已过期，请在终端运行 glab auth login 刷新后重试（或添加个人访问令牌）。"
            : discovery.hosts.length > 0
              ? "glab 里的 GitLab 令牌无效或无法连接。请在终端运行 glab auth login 重新登录。"
              : discovery.error ?? "glab 还没有登录任何 GitLab 账号。在终端里运行 glab auth login（自建实例加 --hostname）。";

      this.cliStatus = {
        glabAvailable: discovery.glabAvailable,
        accounts,
        error,
        checkedAt,
      };
      return this.cliView();
    })().finally(() => {
      this.readingAccounts = undefined;
    });
    return this.readingAccounts;
  }

  hosts(): GitLabHostView[] {
    const stored = this.options.store.gitlabHosts().map((row): GitLabHostView => ({
      baseUrl: row.baseUrl, host: new URL(row.baseUrl).host, username: row.username, tokenSaved: true, source: "token", addedAt: row.addedAt, lastError: row.lastError,
    }));
    const storedBases = new Set(stored.map((entry) => entry.baseUrl.toLowerCase()));
    const fromGlab = this.cliStatus.accounts
      .filter((account) => !this.glabAccountBases(account).some((base) => storedBases.has(base.toLowerCase())))
      .map((account): GitLabHostView => ({
        baseUrl: account.baseUrl,
        host: account.host,
        username: account.user,
        tokenSaved: false,
        source: "glab",
        addedAt: this.cliStatus.checkedAt ?? 0,
        lastError: null,
      }));
    return [...stored, ...fromGlab];
  }

  /** Own usernames on `host` from both saved Keychain PAT hosts and auto-detected glab logins. */
  ownLogins(host: string): string[] {
    const target = host.toLowerCase();
    const logins: string[] = [];
    const seen = new Set<string>();
    const add = (value: string | null | undefined): void => {
      const login = value?.trim();
      if (!login) return;
      const key = login.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      logins.push(login);
    };
    for (const row of this.options.store.gitlabHosts()) {
      if (hostOf(row.baseUrl).toLowerCase() === target) add(row.username);
    }
    for (const account of this.cliStatus.accounts) {
      if (account.host.toLowerCase() === target || hostOf(account.baseUrl).toLowerCase() === target) {
        add(account.user);
      }
    }
    return logins;
  }

  private storedHostFor(url: string): GitLabHostRow | undefined {
    const lower = url.toLowerCase();
    return this.options.store.gitlabHosts()
      .filter((row) => {
        const base = row.baseUrl.toLowerCase();
        return lower === base || lower.startsWith(`${base}/`);
      })
      .sort((a, b) => b.baseUrl.length - a.baseUrl.length)[0];
  }

  private glabAccountBases(account: GitLabAccountView): string[] {
    const webBase = this.glabWebBases.get(account.host.toLowerCase());
    return webBase && webBase.toLowerCase() !== account.baseUrl.toLowerCase()
      ? [account.baseUrl, webBase]
      : [account.baseUrl];
  }

  private glabAccountMatch(url: string): { account: GitLabAccountView; matchedBaseUrl: string } | undefined {
    if (!this.options.glab) return undefined;
    const lower = url.toLowerCase();
    const matches: Array<{ account: GitLabAccountView; matchedBaseUrl: string }> = [];
    for (const account of this.cliStatus.accounts) {
      for (const candidate of this.glabAccountBases(account)) {
        const base = candidate.toLowerCase();
        if (lower === base || lower.startsWith(`${base}/`)) {
          matches.push({ account, matchedBaseUrl: candidate });
        }
      }
    }
    return matches.sort((a, b) => b.matchedBaseUrl.length - a.matchedBaseUrl.length)[0];
  }

  /** The saved host (or auto-detected glab host) a GitLab URL is on; the longest base wins. */
  hostFor(url: string): GitLabHostRow | undefined {
    const stored = this.storedHostFor(url);
    if (stored) return stored;
    const match = this.glabAccountMatch(url);
    if (!match) return undefined;
    return { baseUrl: match.matchedBaseUrl, username: match.account.user, tokenRef: "", addedAt: this.cliStatus.checkedAt ?? 0, lastError: null };
  }

  /** An SSH clone URL carries a namespace and an SSH port, but no web installation path or port. */
  projectForRemote(url: string, ssh: boolean): string | undefined {
    const remote = new URL(url);
    if (ssh) {
      const bases = [
        ...this.options.store.gitlabHosts().map((host) => host.baseUrl),
        ...this.cliStatus.accounts.map((account) => this.glabWebBases.get(account.host.toLowerCase()) ?? account.baseUrl),
      ];
      const matches = [...new Set(bases.filter((base) => new URL(base).hostname === remote.hostname))];
      if (matches.length > 1) throw new GitLabError("同一 SSH 主机对应多个 GitLab 实例，无法确定项目的网页地址。请使用该项目的 HTTPS 克隆地址来区分。");
      if (matches[0]) return matches[0] + remote.pathname;
    }
    return this.hostFor(url) || /(^|\.)gitlab\./iu.test(remote.hostname) ? url : undefined;
  }

  /** Checks the token with GitLab (who it belongs to), then keeps it in the Keychain. */
  async saveHost(baseUrlInput: unknown, tokenInput: unknown): Promise<GitLabHostView> {
    const baseUrl = normalizeGitLabBaseUrl(baseUrlInput);
    if (!baseUrl) throw new GitLabError("请填写 GitLab 的 https 地址，例如 https://gitlab.example.com");
    const token = typeof tokenInput === "string" ? tokenInput.trim() : "";
    if (!token || token.length > 500 || /\s/u.test(token)) throw new GitLabError("请粘贴 GitLab 的访问令牌（Personal Access Token）");
    const user = record(await this.call(baseUrl, token, "GET", "/user"));
    const username = text(user.username) || null;
    const reference = this.options.tokenReference(baseUrl);
    await this.options.keychain.setSecret(reference, token);
    this.options.store.saveGitlabHost({ baseUrl, username, tokenRef: reference });
    this.tokens.set(baseUrl, { token, at: this.now() });
    return this.hosts().find((host) => host.baseUrl === baseUrl)!;
  }

  async removeHost(baseUrlInput: unknown): Promise<void> {
    const baseUrl = normalizeGitLabBaseUrl(baseUrlInput);
    if (!baseUrl) return;
    const row = this.options.store.removeGitlabHost(baseUrl);
    this.tokens.delete(baseUrl);
    if (row) await this.options.keychain.deleteSecret(row.tokenRef).catch(() => false);
  }

  private async token(row: GitLabHostRow): Promise<string> {
    const cached = this.tokens.get(row.baseUrl);
    if (cached && this.now() - cached.at < TOKEN_CACHE_MS) return cached.token;
    const token = await this.options.keychain.getSecret(row.tokenRef);
    if (!token) throw new GitLabError(`钥匙串里没有 ${new URL(row.baseUrl).host} 的 GitLab 令牌，请在 设置 › Bots › 连接器 里重新保存。`);
    this.tokens.set(row.baseUrl, { token, at: this.now() });
    return token;
  }

  /**
   * Resolves both the matching glab account AND its credential atomically for `url`.
   * If `readAccounts()` advances `glabTokenGeneration` while `tokenFor()` is in flight, retries
   * against the freshly matched account for `url` so a new token is NEVER paired with a stale
   * `account.baseUrl` (e.g. after switching `api_host`).
   */
  private async resolveGlabCredential(
    url: string,
    attempt = 0,
  ): Promise<{ account: GitLabAccountView; cred: GitLabAuthCredential }> {
    const match = this.glabAccountMatch(url);
    if (!match) {
      throw new GitLabError(`还没有 ${hostOf(url)} 的 GitLab 登录：在终端运行 glab auth login，或到 设置 › Bots › 连接器 › GitLab 添加访问令牌。`);
    }
    const { account } = match;
    const key = account.host.toLowerCase();
    const generation = this.glabTokenGeneration;
    const cached = this.glabTokens.get(key);
    if (cached && this.now() - cached.at < TOKEN_CACHE_MS) {
      return { account, cred: cached.cred };
    }

    const existing = this.loadingGlabTokens.get(key);
    if (existing && existing.generation === generation) {
      const cred = await existing.promise;
      if (generation !== this.glabTokenGeneration) {
        if (attempt < 1) return await this.resolveGlabCredential(url, attempt + 1);
        throw new GitLabError(`glab 的 ${account.host} 登录状态已变化，请重试。`, 401);
      }
      return { account, cred };
    }

    let entry: { generation: number; promise: Promise<GitLabAuthCredential> };
    const promise = (async (): Promise<GitLabAuthCredential> => {
      const cred = await this.options.glab?.tokenFor(account.host);
      if (generation !== this.glabTokenGeneration) {
        throw new GitLabError(`glab 的 ${account.host} 登录状态已变化，请重试。`, 401);
      }
      if (!cred) {
        throw new GitLabError(`glab 没有 ${account.host} 的有效令牌，请在终端运行 glab auth login（或到 设置 › Bots › 连接器 › GitLab 添加访问令牌）。`, 401);
      }
      this.glabTokens.set(key, { cred, at: this.now() });
      return cred;
    })().finally(() => {
      if (this.loadingGlabTokens.get(key) === entry) {
        this.loadingGlabTokens.delete(key);
      }
    });
    entry = { generation, promise };
    this.loadingGlabTokens.set(key, entry);
    try {
      const cred = await promise;
      if (generation !== this.glabTokenGeneration) {
        if (attempt < 1) return await this.resolveGlabCredential(url, attempt + 1);
        throw new GitLabError(`glab 的 ${account.host} 登录状态已变化，请重试。`, 401);
      }
      return { account, cred };
    } catch (error) {
      if (generation !== this.glabTokenGeneration && attempt < 1) {
        return await this.resolveGlabCredential(url, attempt + 1);
      }
      throw error;
    }
  }

  /** One API call. Errors say what happened in plain words; none carries the token. */
  private async call(
    baseUrl: string,
    auth: string | GitLabAuthCredential,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    trace = false,
  ): Promise<unknown> {
    const fetcher = this.options.fetch ?? fetch;
    const normalizedBase = normalizeGitLabBaseUrl(baseUrl);
    if (!normalizedBase) throw new GitLabError("GitLab 请求地址无效。");
    const target = `${normalizedBase}/api/v4${path}`;
    if (!path.startsWith("/") || originOf(target) !== originOf(normalizedBase)) throw new GitLabError("GitLab 请求地址无效。");
    const cred: GitLabAuthCredential = typeof auth === "string" ? { token: auth, kind: "private-token" } : auth;
    const authHeader: Record<string, string> = cred.kind === "bearer"
      ? { Authorization: `Bearer ${cred.token}` }
      : { "PRIVATE-TOKEN": cred.token };
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const send = (range: boolean) => fetcher(target, {
      method,
      headers: {
        ...authHeader,
        accept: trace ? "text/plain" : "application/json",
        ...(range ? { Range: `bytes=-${TRACE_TAIL_BYTES}`, "Accept-Encoding": "identity" } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal,
    });
    let response: Response;
    try {
      response = await send(trace);
      if (trace && ([400, 416, 501].includes(response.status) || isUnverifiedPartialTrace(response))) {
        // Some proxies reject suffix ranges, or return a prefix instead. Retry the same
        // trace once without Range, with the original timeout and origin restrictions.
        await response.body?.cancel().catch(() => undefined);
        response = await send(false);
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      throw new GitLabError(name === "TimeoutError" || name === "AbortError" ? `${new URL(normalizedBase).host} 在 ${TIMEOUT_MS / 1000} 秒内没有响应。` : `连不上 ${new URL(normalizedBase).host}（要在公司网络或 VPN 里吗？）。`);
    }
    if (!response.ok || (trace && isUnverifiedPartialTrace(response))) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) throw new GitLabError("GitLab 不认这个令牌（已过期或被撤销）。", 401);
      if (response.status === 403) throw new GitLabError("令牌没有这项权限（读需要 read_api，发回回复需要 api）。", 403);
      if (response.status === 404) throw new GitLabError("GitLab 上找不到它（或者令牌看不到这个项目）。", 404);
      if (response.status === 429) throw new GitLabError("GitLab 说请求太频繁，稍后再试。", 429);
      if (response.status === 206) throw new GitLabError("GitLab 返回了部分日志，无法确认作业日志的末尾。", 206);
      throw new GitLabError(`GitLab 返回了 ${response.status}。`, response.status);
    }
    if (trace) return sliceCheckLogTail(await readTraceTail(response));
    const raw = await readCapped(response);
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      throw new GitLabError("GitLab 返回的内容无法识别（地址是 GitLab 吗？）。");
    }
  }

  private async request(url: string, method: "GET" | "POST", path: string, body?: unknown, trace = false): Promise<unknown> {
    const row = this.storedHostFor(url);
    if (row) {
      // A token only ever goes to its own saved host, whatever a link says.
      if (originOf(url) !== originOf(row.baseUrl)) throw new GitLabError(`${hostOf(url)} 不是保存令牌的 GitLab 主机。`);
      try {
        const value = await this.call(row.baseUrl, await this.token(row), method, path, body, trace);
        if (row.lastError) this.options.store.setGitlabError(row.baseUrl, null);
        return value;
      } catch (error) {
        if (error instanceof GitLabError && error.status === 401) {
          this.tokens.delete(row.baseUrl);
          this.options.store.setGitlabError(row.baseUrl, error.message);
        }
        throw error;
      }
    }
    if (this.options.glab && this.glabAccountMatch(url)) {
      const { account, cred } = await this.resolveGlabCredential(url);
      const allowedOrigins = this.glabAccountBases(account).map(originOf);
      if (!allowedOrigins.includes(originOf(url))) {
        throw new GitLabError(`${hostOf(url)} 不是 glab 登录的 GitLab 主机。`);
      }
      try {
        return await this.call(account.baseUrl, cred, method, path, body, trace);
      } catch (error) {
        if (error instanceof GitLabError && error.status === 401) {
          this.invalidateGlabTokens(account.host);
          if (cred.kind === "bearer") {
            throw new GitLabError("glab 的 OAuth 登录已过期，请在终端运行 glab auth login 刷新后重试（或添加个人访问令牌）。", 401);
          }
        }
        throw error;
      }
    }
    throw new GitLabError(`还没有 ${hostOf(url)} 的 GitLab 登录：在终端运行 glab auth login，或到 设置 › Bots › 连接器 › GitLab 添加访问令牌。`);
  }

  /**
   * The MR's project and number. A GitLab installed under a path (https://example.com/gitlab) has that
   * path in every MR URL; it belongs to the installation, not to the project's namespace.
   */
  private mergeRequestPath(url: string): { project: string; iid: number; place: string; url: string } {
    const ref = parseMergeRequestRef(url);
    if (!ref) throw new GitLabError("不是 GitLab 的 MR");
    let project = ref.project;
    const row = this.hostFor(ref.url);
    if (row) {
      const match = /^([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d{1,9})$/u.exec(ref.url.slice(row.baseUrl.length + 1));
      if (!match) throw new GitLabError("这个 MR 地址不在保存的 GitLab 地址下。");
      project = match[1]!;
    }
    return { project: encodeURIComponent(project), iid: ref.number, place: `${project}!${ref.number}`, url: ref.url };
  }

  async branchReview(url: string, branch: string): Promise<GitLabBranchReview> {
    const base = this.hostFor(url)?.baseUrl ?? new URL(url).origin;
    return readGitLabBranchReview(url, base, branch, (path) => this.request(url, "GET", path));
  }

  async jobLog(projectUrl: string, projectId: number, jobId: number): Promise<string> {
    return text(await this.request(projectUrl, "GET", `/projects/${projectId}/jobs/${jobId}/trace`, undefined, true));
  }

  /** An item chip's live state. */
  async mergeRequest(url: string): Promise<BotItemPullRequestRead> {
    try {
      const { project, iid, url: ref } = this.mergeRequestPath(url);
      const [mr, approvals] = await Promise.all([
        this.request(ref, "GET", `/projects/${project}/merge_requests/${iid}`),
        this.request(ref, "GET", `/projects/${project}/merge_requests/${iid}/approvals`).catch(() => null),
      ]);
      return { ok: true, pr: mergeRequestState(mr, approvals, this.now()) };
    } catch (error) {
      return { ok: false, reason: "unavailable", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** What the event poller compares. */
  async snapshot(url: string): Promise<ForgeSnapshot> {
    const { project, iid, place, url: ref } = this.mergeRequestPath(url);
    const mr = record(await this.request(ref, "GET", `/projects/${project}/merge_requests/${iid}`));
    const notes = await this.request(ref, "GET", `/projects/${project}/merge_requests/${iid}/notes?sort=desc&order_by=created_at&per_page=50`);
    const comments = (Array.isArray(notes) ? notes : []).flatMap((entry): ForgeComment[] => {
      const note = record(entry);
      if (note.system === true || typeof note.id !== "number") return [];
      const position = record(note.position);
      const path = text(position.new_path) || text(position.old_path);
      return [{
        id: `note-${note.id}`, kind: text(note.type) === "DiffNote" ? "review_comment" : "comment", author: author(note.author), body: text(note.body),
        url: text(mr.web_url) ? `${text(mr.web_url)}#note_${note.id}` : null, at: time(note.created_at), ...(path ? { path } : {}),
      }];
    });
    const pipeline = record(mr.head_pipeline);
    const failures = ["failed"].includes(text(pipeline.status)) && typeof pipeline.id === "number"
      ? [{ key: `pipeline:${pipeline.id}`, name: `流水线 #${pipeline.id}` }]
      : [];
    const state = text(mr.state);
    return {
      source: "gitlab",
      ref,
      place,
      host: hostOf(ref),
      title: text(mr.title),
      state: state === "merged" ? "merged" : state === "closed" || state === "locked" ? "closed" : "open",
      comments,
      failures,
    };
  }

  /** Posts a Bot's reply as an MR note; returns its id (`note-5`). */
  async note(url: string, body: string): Promise<string | null> {
    const { project, iid, url: ref } = this.mergeRequestPath(url);
    const note = record(await this.request(ref, "POST", `/projects/${project}/merge_requests/${iid}/notes`, { body: body.slice(0, GITLAB_NOTE_MAX) }));
    return typeof note.id === "number" ? `note-${note.id}` : null;
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A 206 is useful as a tail only when its Content-Range reaches the end of the trace. */
function isUnverifiedPartialTrace(response: Response): boolean {
  if (response.status !== 206) return false;
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/iu.exec(response.headers.get("content-range") ?? "");
  if (!range) return true;
  const [start, end, total] = range.slice(1).map(Number);
  return !Number.isSafeInteger(total) || start > end || end + 1 !== total;
}

async function readTraceTail(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  // Range may be ignored or refused. A circular buffer keeps a fixed memory budget
  // even for a full trace delivered in many tiny chunks or a single oversized chunk.
  const tail = Buffer.allocUnsafe(TRACE_TAIL_BYTES);
  let total = 0;
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    const chunk = value.subarray(-tail.length);
    const first = Math.min(chunk.byteLength, tail.length - offset);
    tail.set(chunk.subarray(0, first), offset);
    tail.set(chunk.subarray(first), 0);
    offset = (offset + chunk.byteLength) % tail.length;
  }
  const bytes = total <= tail.length ? tail.subarray(0, total)
    : Buffer.concat([tail.subarray(offset), tail.subarray(0, offset)]);
  let start = 0;
  // A clipped UTF-8 character can leave one or more continuation bytes at the start.
  if (total > tail.length || response.status === 206) {
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  }
  return bytes.toString("utf8", start);
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new GitLabError("GitLab 返回的内容太大。");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}
