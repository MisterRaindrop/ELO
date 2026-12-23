import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { normalizeGitLabBaseUrl } from "../../shared/bot-connectors";
import { chatRequest, record, text } from "../connectors/chat-http";
import type { GitLabClient } from "../connectors/gitlab-client";
import { glabArgv } from "../connectors/gitlab-cli";
import { LinearClient } from "../connectors/linear-client";
import { remoteWebUrl } from "../workbench/git-actions/GitActionsService";
import { redactSecrets, type HostCommandOptions, type HostCommandResult } from "../workbench/git-actions/host-command";
import { createMobileTextRedactor } from "./mobile-credential-text";

export const trackerLabels = { github: "GitHub", gitlab: "GitLab", linear: "Linear", jira: "Jira" } as const;
export type TrackerProvider = keyof typeof trackerLabels;

interface TrackerComment {
  author?: string;
  body: string;
  createdAt?: string;
}

export interface TrackerItem {
  id: string;
  provider: TrackerProvider;
  kind: "issue" | "pr" | "mr";
  identifier: string;
  number?: number;
  title: string;
  body?: string;
  state: string;
  author?: string;
  labels: string[];
  branch?: string;
  url?: string;
  updatedAt?: string;
  commentCount: number;
  comments: TrackerComment[];
}

interface TrackerSource {
  provider: TrackerProvider;
  label: string;
  configured: boolean;
  detail?: string;
  reason?: string;
}

interface TrackerContext {
  hostId?: string;
  repoPath?: string;
}

interface ItemRequest extends TrackerContext {
  kind: "all" | "issue" | "pr" | "mr";
  state: "open" | "all";
  query: string;
  limit: number;
}

interface JiraCredentials {
  baseUrl: string;
  email: string;
  apiToken: string;
}

type MaybePromise<T> = T | Promise<T>;

export interface MobileIssueTrackersDependencies {
  /** Resolve the selected host using HostCommandRunner. An omitted host selects this Mac. */
  runCommand(hostId: string | undefined, options: HostCommandOptions): Promise<HostCommandResult>;
  gitLabClient?: Pick<GitLabClient, "projectForRemote">;
  /** For a remote, look up the saved account for that host. Without a host, use the active account. */
  getGitLabCredentials?(host?: string): MaybePromise<{ baseUrl: string; token: string } | null | undefined>;
  getLinearApiKey?(): MaybePromise<string | null | undefined>;
  /** Settings/Keychain take precedence over the Mac's Jira environment. */
  getJiraCredentials?(): MaybePromise<JiraCredentials | null | undefined>;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  linearClient?: Pick<LinearClient, "graphql">;
}

const MAX_COMMENTS = 5;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
// gh applies enterprise environment tokens to any non-cloud hostname. A checkout's
// origin can use a login already scoped to that host.
const ghPrefix = ["env", "-u", "GH_DEBUG", "-u", "GH_ENTERPRISE_TOKEN", "-u", "GITHUB_ENTERPRISE_TOKEN", // gitleaks:allow
  "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1", "gh"];
const identifierPattern = /^[#!A-Za-z0-9._-]{1,64}$/u;
const jiraKey = /^[A-Z][A-Z0-9_]*-\d+$/iu;

class TrackerError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function readInput(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TrackerError(400, "Invalid tracker request");
  return record(value);
}

function context(input: Record<string, unknown>): TrackerContext {
  const { hostId, repoPath } = input;
  if (hostId !== undefined && (typeof hostId !== "string" || !hostId.trim() || /[\x00-\x1f\x7f]/u.test(hostId))) {
    throw new TrackerError(400, "Invalid host ID");
  }
  if (repoPath !== undefined && (typeof repoPath !== "string" || !repoPath.startsWith("/")
    || Buffer.byteLength(repoPath) > 4096 || /[\x00-\x1f\x7f]/u.test(repoPath))) {
    throw new TrackerError(400, "Invalid repository path");
  }
  return { hostId, repoPath };
}

function itemRequest(input: Record<string, unknown>): ItemRequest {
  const { provider, kind = "all", state = "open", limit = 30, query = "" } = input;
  if (kind !== "all" && kind !== "issue" && kind !== "pr" && !(kind === "mr" && provider === "gitlab")) {
    throw new TrackerError(400, "Invalid tracker kind");
  }
  if (state !== "open" && state !== "all") throw new TrackerError(400, "Invalid tracker state");
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) throw new TrackerError(400, "Invalid tracker limit");
  if (typeof query !== "string" || query.length > 500 || /[\x00-\x1f\x7f]/u.test(query)) throw new TrackerError(400, "Invalid tracker query");
  return { ...context(input), kind, state, limit: Math.min(limit, 50), query: query.trim() };
}

function isProvider(value: unknown): value is TrackerProvider {
  return typeof value === "string" && Object.hasOwn(trackerLabels, value);
}

function source(provider: TrackerProvider, configured: boolean, message: string): TrackerSource {
  return { provider, label: trackerLabels[provider], configured, ...(configured ? { detail: message } : { reason: message }) };
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function requiredList(value: unknown, provider: TrackerProvider) {
  if (!Array.isArray(value)) throw new TrackerError(502, `${trackerLabels[provider]} returned an invalid item list.`);
  return records(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.map((label) => text(label) || text(record(label).name)).filter(Boolean) : [];
}

function timestamp(value: unknown): string | undefined {
  const time = Date.parse(text(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function byUpdated(a: TrackerItem, b: TrackerItem): number {
  return (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0);
}

function httpsLink(value: unknown): string | undefined {
  const raw = text(value);
  if (!/^https:\/\//iu.test(raw) || /[\s\\]/u.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    return url.username || url.password ? undefined : raw;
  } catch {
    return undefined;
  }
}

export function createTrackerTextRedactor(secrets: readonly string[] = []) {
  const redactMobileText = createMobileTextRedactor(secrets);
  return (value: string) => redactSecrets(redactMobileText(value));
}

function redactItem(item: TrackerItem, redact: ReturnType<typeof createMobileTextRedactor>): TrackerItem {
  const optional = (value: string | undefined) => value ? redact(value) : undefined;
  const comments = item.comments
    .filter(({ body }) => body.trim()).sort((a, b) => (Date.parse(a.createdAt ?? "") || 0) - (Date.parse(b.createdAt ?? "") || 0))
    .slice(-MAX_COMMENTS).map(({ author, body, createdAt }) => ({
      author: optional(author), body: redact(body).slice(0, 2_000), createdAt,
    }));
  const url = item.url && redact(item.url);
  return {
    ...item, id: redact(item.id), identifier: redact(item.identifier), title: redact(item.title).slice(0, 500),
    body: optional(item.body)?.slice(0, 8_000), state: redact(item.state), author: optional(item.author),
    labels: item.labels.map(redact), branch: optional(item.branch), url: httpsLink(url), comments,
  };
}

const ghFields = `id number title body state author { login } labels(first: 30) { nodes { name } }
  url updatedAt comments(last: ${MAX_COMMENTS}) { totalCount nodes { author { login } body createdAt } }`;
const linearSearch = `query MobileTrackerIssues($limit: Int!, $filter: IssueFilter) {
  issues(first: $limit, orderBy: updatedAt, filter: $filter) {
    nodes { id identifier title description url updatedAt state { name } creator { name displayName }
      labels { nodes { name } } comments(first: 25, orderBy: createdAt) {
        nodes { body createdAt user { name displayName } }
      }
    }
  }
}`;

interface Origin {
  url: URL;
  ssh: boolean;
}

function gitOrigin(remote: string): Origin | undefined {
  const webUrl = remoteWebUrl(remote.trim());
  return webUrl ? { url: new URL(webUrl), ssh: !/^https?:\/\//iu.test(remote.trim()) } : undefined;
}

function isGitHubHost(host: string): boolean {
  return /(?:^|\.)github\./iu.test(host) || host === "ghe.com" || host.endsWith(".ghe.com");
}

function githubRepository(origin: Origin | undefined): string | undefined {
  const path = origin?.url.pathname.slice(1);
  return path && /^[\w.-]+\/[\w.-]+$/u.test(path) ? path : undefined;
}

function gitlabCommand(args: string[]): string[] {
  const [env, ...prefix] = glabArgv([]);
  return [env, "-u", "GITLAB_API_HOST", "-u", "CI_JOB_TOKEN", ...prefix.slice(0, -1),
    "GLAB_API_PROTOCOL=https", "glab", ...args];
}

function gitLabProject(origin: Origin, base: string): string | undefined {
  const { url, ssh } = origin;
  const server = new URL(base);
  if (ssh && server.hostname === url.hostname) return url.pathname.slice(1);
  if (url.origin === server.origin && url.href.startsWith(`${base}/`)) return url.href.slice(base.length + 1);
  return undefined;
}

const blockedV4 = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blockedV4.addSubnet(address, bits);

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  blockedV6.addSubnet(address, bits, "ipv6");
}

function publicAddress({ address, family }: LookupAddress): boolean {
  if (isIP(address) !== family || address.includes("%")) return false;
  if (family === 4) return !blockedV4.check(address);
  return family === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}

function jiraOrigin(raw: string): URL {
  const match = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::443)?\/?$/iu.exec(raw);
  if (!match || match[0] !== raw || !URL.canParse(raw)) throw new TrackerError(400, "Jira requires a public HTTPS origin.");
  const url = new URL(raw);
  if (url.hostname !== match[1].toLowerCase() || isIP(url.hostname)
    || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/iu.test(url.hostname)
    || url.hostname.length > 253
    || url.hostname.split(".").some((label) => label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    throw new TrackerError(400, "Jira requires a public HTTPS origin.");
  }
  return url;
}

async function publicJiraAddresses(origin: URL): Promise<LookupAddress[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      dnsLookup(origin.hostname, { all: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(reject, 4_000, new Error("DNS timeout")); }),
    ]);
    if (addresses.length && addresses.every(publicAddress)) return addresses;
  } catch {
    // The resolver may include the configured address in its error.
  } finally {
    clearTimeout(timer);
  }
  throw new TrackerError(400, "Jira requires a hostname that resolves only to public addresses.");
}

function jiraSearch(origin: URL, addresses: LookupAddress[], authorization: string, body: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new TrackerError(502, "Unable to read Jira issues."));
    const req = httpsRequest(new URL("/rest/api/3/search/jql", origin), {
      method: "POST", agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(TIMEOUT_MS),
      // Pin the validated DNS answers while retaining the configured host for TLS verification.
      lookup: (_hostname, options, done) => {
        if (options.all) done(null, addresses);
        else done(null, addresses[0].address, addresses[0].family);
      },
      headers: { authorization, accept: "application/json", "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (res) => {
      const status = res.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        res.destroy(); // Includes redirects. No Location header is used.
        reject(new TrackerError(status >= 400 && status < 500 ? status : 502, `Jira search failed (HTTP ${status}).`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", failed);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
        else { failed(); res.destroy(); }
      });
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { failed(); }
      });
    });
    req.on("error", failed);
    req.end(body);
  });
}

function jiraPlainText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (depth > 24) return "";
  const node = record(value);
  if (node.type === "text") return text(node.text);
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention" || node.type === "emoji") return text(record(node.attrs).text);
  const parts = records(node.content).map((child) => jiraPlainText(child, depth + 1));
  return parts.join(["paragraph", "heading", "codeBlock"].includes(text(node.type)) ? "" : "\n");
}

function jiraJql({ state, query }: ItemRequest): string {
  const [, project, search = ""] = /^project:\s*([a-z][a-z0-9_]*)\b\s*(.*)$/iu.exec(query) ?? [];
  const term = project ? search : query;
  const clauses: string[] = [];
  if (project) clauses.push(`project = ${JSON.stringify(project.toUpperCase())}`);
  if (jiraKey.test(term)) clauses.push(`key = ${JSON.stringify(term.toUpperCase())}`);
  else if (term) clauses.push(`text ~ ${JSON.stringify(term)}`);
  if (!clauses.length) clauses.push("updated >= -90d");
  if (state === "open") clauses.push("statusCategory != Done");
  return `${clauses.join(" AND ")} ORDER BY updated DESC`;
}

export function createMobileIssueTrackersHandlers(deps: MobileIssueTrackersDependencies) {
  const linear = deps.linearClient ?? new LinearClient(deps.fetch);
  const env = deps.env ?? process.env;
  const run = ({ hostId, repoPath }: TrackerContext, argv: string[], stdin?: string, timeoutMs = TIMEOUT_MS) => deps.runCommand(hostId, {
    cwd: repoPath ?? "/", argv, stdin, login: true, timeoutMs, outputLimitBytes: MAX_RESPONSE_BYTES,
  });
  const ready = async (scope: TrackerContext, argv: string[]) => {
    try { return (await run(scope, argv)).exitCode === 0; }
    catch { return false; }
  };
  const readOrigin = async (scope: TrackerContext) => {
    if (!scope.repoPath) return undefined;
    try {
      const result = await run(scope, ["git", "remote", "get-url", "origin"]);
      return result.exitCode === 0 && !result.truncated ? gitOrigin(result.stdout) : undefined;
    } catch { return undefined; }
  };
  const commandJson = async (scope: TrackerContext, provider: TrackerProvider, argv: string[], stdin?: string, timeoutMs?: number): Promise<unknown> => {
    const result = await run(scope, argv, stdin, timeoutMs);
    if (result.exitCode !== 0) throw new TrackerError(502, `${trackerLabels[provider]} CLI could not read tracker data. Check CLI login on the selected host.`);
    if (result.truncated) throw new TrackerError(502, `${trackerLabels[provider]} returned too much data. Try a smaller limit.`);
    try { return JSON.parse(result.stdout); }
    catch { throw new TrackerError(502, `${trackerLabels[provider]} CLI returned invalid JSON.`); }
  };
  const gitLabCredentials = async (origin?: Origin) => {
    const config = await deps.getGitLabCredentials?.(origin?.url.host);
    const base = normalizeGitLabBaseUrl(config?.baseUrl);
    const token = config?.token?.trim();
    return base && token && !/\s/u.test(token) && (!origin || gitLabProject(origin, base) !== undefined) ? { base, token } : undefined;
  };
  const jiraCredentials = async (): Promise<JiraCredentials | undefined> => {
    const config = await deps.getJiraCredentials?.() ?? {
      baseUrl: env.JIRA_BASE_URL ?? "", email: env.JIRA_EMAIL ?? "", apiToken: env.JIRA_API_TOKEN ?? "",
    };
    if (!config.baseUrl || !config.email || !config.apiToken) return undefined;
    if (!/^[^\s:@]+@[^\s:@]+$/u.test(config.email) || /\s/u.test(config.apiToken)) {
      throw new TrackerError(400, "Jira requires an email address and API token.");
    }
    return config;
  };

  async function githubItems(input: ItemRequest): Promise<TrackerItem[]> {
    const origin = await readOrigin(input);
    const repository = githubRepository(origin);
    if (input.repoPath && !repository) {
      throw new TrackerError(400, "A GitHub repository origin is required.");
    }
    const host = origin?.url.hostname ?? "github.com";
    const gh = [...ghPrefix, "api", "--hostname", host];
    let scope = repository && `repo:${repository}`;
    if (!scope) {
      const login = text(record(await commandJson(input, "github", [...gh, "user"])).login);
      if (!/^[a-z0-9][a-z0-9-]{0,99}$/iu.test(login)) throw new TrackerError(502, "GitHub did not return an account login.");
      scope = `involves:${login}`;
    }
    const terms = [scope, input.state === "open" ? "is:open" : "", input.query ? JSON.stringify(input.query) : "", "sort:updated-desc"].filter(Boolean).join(" ");
    const issues = input.kind !== "pr";
    const prs = input.kind !== "issue";
    const query = `query MobileTrackers($terms: String!, $limit: Int!) {
      search(query: $terms, type: ISSUE, first: $limit) {
        nodes { __typename ${issues ? `... on Issue { ${ghFields} }` : ""}
          ${prs ? `... on PullRequest { ${ghFields} headRefName }` : ""} }
      }
    }`;
    const read = async (kind: "issue" | "pr") => {
      const response = record(await commandJson(input, "github", [...gh, "graphql", "--method", "POST", "--input", "-"],
        JSON.stringify({ query, variables: { terms: `${terms} is:${kind}`, limit: input.limit } })));
      if (records(response.errors).length) throw new TrackerError(502, "GitHub could not search tracker items.");
      return requiredList(record(record(response.data).search).nodes, "github").flatMap((item): TrackerItem[] => {
        const number = positiveInteger(item.number);
        if (!number || item.__typename !== (kind === "issue" ? "Issue" : "PullRequest")) return [];
        const comments = record(item.comments);
        const nodes = records(comments.nodes);
        return [{
          id: text(item.id) || `github:${host}:${repository ?? text(item.url)}:${kind}:${number}`,
          provider: "github", kind, identifier: `#${number}`, number, title: text(item.title), body: text(item.body),
          state: text(item.state).toLowerCase(), author: text(record(item.author).login), labels: names(record(item.labels).nodes),
          branch: text(item.headRefName), url: text(item.url), updatedAt: timestamp(item.updatedAt),
          commentCount: positiveInteger(comments.totalCount) ?? nodes.length,
          comments: nodes.map((node) => ({ author: text(record(node.author).login), body: text(node.body), createdAt: timestamp(node.createdAt) })),
        }];
      });
    };
    return (await Promise.all([...(issues ? [read("issue")] : []), ...(prs ? [read("pr")] : [])])).flat();
  }

  async function gitlabItems(input: ItemRequest, secrets: string[]): Promise<TrackerItem[]> {
    const origin = await readOrigin(input);
    if (input.repoPath && !origin) throw new TrackerError(400, "A GitLab repository origin is required.");
    const matching = await gitLabCredentials(origin);
    const active = origin && !matching ? await gitLabCredentials() : undefined;
    const config = matching ?? (origin && active && gitLabProject(origin, active.base) !== undefined ? active : undefined);
    if (config) secrets.push(config.token);
    const routed = origin && !config && deps.gitLabClient?.projectForRemote(origin.url.href, origin.ssh);
    const host = config ? new URL(config.base).host : routed ? new URL(routed).host : origin?.url.host ?? "gitlab.com";
    const project = origin && (config ? gitLabProject(origin, config.base) : origin.url.pathname.slice(1));
    const projectId = project ? encodeURIComponent(project) : undefined;
    const read = async (path: string, timeoutMs = TIMEOUT_MS) => {
      if (config) {
        const reply = await chatRequest({ fetch: deps.fetch ?? fetch, origin: new URL(config.base).origin, service: "GitLab", timeoutMs },
          `${config.base}/api/v4/${path}`, { headers: { "private-token": config.token } });
        if (reply.status >= 400) throw new TrackerError(reply.status, `GitLab search failed (HTTP ${reply.status}).`);
        return reply.body;
      }
      return commandJson({ hostId: input.hostId }, "gitlab", gitlabCommand(["api", "--hostname", host, "--method", "GET", path]), undefined, timeoutMs);
    };
    const reference = /^([#!])([1-9]\d*)$/u.exec(input.query);
    const iid = reference && positiveInteger(Number(reference[2]));
    const referenceKind = reference?.[1] === "!" ? "mr" : "issue";
    const kinds = input.kind === "all" ? ["issue", "mr"] as const : [input.kind === "issue" ? "issue" : "mr"] as const;
    const lists = await Promise.all(kinds.filter((kind) => !iid || kind === referenceKind).map(async (kind) => {
      const resource = kind === "issue" ? "issues" : "merge_requests";
      const params = new URLSearchParams({
        order_by: "updated_at", sort: "desc", per_page: String(input.limit),
        scope: projectId ? "all" : "assigned_to_me",
      });
      if (input.state === "open") params.set("state", "opened");
      if (iid && projectId) params.set("iids[]", String(iid));
      else if (input.query && !iid) params.set("search", input.query);
      const endpoint = `${projectId ? `projects/${projectId}/` : ""}${resource}?${params}`;
      return requiredList(await read(endpoint), "gitlab").flatMap((entry) => {
        const number = positiveInteger(entry.iid);
        const project = positiveInteger(entry.project_id) ?? positiveInteger(entry.target_project_id) ?? projectId;
        if (!number || !project || (iid && iid !== number)) return [];
        const item: TrackerItem = {
          id: `gitlab:${host}:${kind}:${positiveInteger(entry.id) ?? `${project}:${number}`}`, provider: "gitlab", kind,
          identifier: `${kind === "mr" ? "!" : "#"}${number}`, number, title: text(entry.title), body: text(entry.description),
          state: entry.state === "opened" ? "open" : text(entry.state), author: text(record(entry.author).username),
          labels: names(entry.labels), branch: text(entry.source_branch), url: text(entry.web_url), updatedAt: timestamp(entry.updated_at),
          commentCount: positiveInteger(entry.user_notes_count) ?? 0, comments: [],
        };
        return [{ item, notes: `projects/${project}/${resource}/${number}/notes?sort=desc&order_by=created_at&per_page=20&activity_filter=only_comments`, skipNotes: entry.user_notes_count === 0 }];
      });
    }));
    const selected = lists.flat().sort((a, b) => byUpdated(a.item, b.item)).slice(0, input.limit);
    const notesDeadline = Date.now() + TIMEOUT_MS;
    for (let i = 0; i < selected.length; i += 5) {
      const timeLeft = notesDeadline - Date.now();
      if (timeLeft <= 0) break;
      await Promise.all(selected.slice(i, i + 5).map(async ({ item, notes, skipNotes }) => {
        if (skipNotes) return;
        try {
          item.comments = requiredList(await read(notes, timeLeft), "gitlab").filter((note) => note.system !== true)
            .map((note) => ({ author: text(record(note.author).username), body: text(note.body), createdAt: timestamp(note.created_at) }));
          item.commentCount = Math.max(item.commentCount, item.comments.length);
        } catch {
          // Keep the item and its reported count if notes are unavailable.
        }
      }));
    }
    return selected.map(({ item }) => item);
  }

  async function linearItems(input: ItemRequest, secrets: string[]): Promise<TrackerItem[]> {
    const apiKey = (await deps.getLinearApiKey?.())?.trim();
    if (!apiKey) throw new TrackerError(400, "Configure a Linear API key to read issues.");
    secrets.push(apiKey);
    const filter: Record<string, unknown> = {};
    if (input.state === "open") filter.state = { type: { nin: ["completed", "canceled"] } };
    if (input.query) {
      const [, team, number] = /^([a-z][a-z0-9_]*)-(\d{1,9})$/iu.exec(input.query) ?? [];
      const containsIgnoreCase = input.query;
      filter.or = [
        { title: { containsIgnoreCase } }, { description: { containsIgnoreCase } },
        ...(team ? [{ team: { key: { eq: team.toUpperCase() } }, number: { eq: Number(number) } }] : []),
      ];
    }
    const response = await linear.graphql(apiKey, linearSearch, { limit: input.limit, filter });
    return requiredList(record(response.issues).nodes, "linear").flatMap((entry): TrackerItem[] => {
      const identifier = text(entry.identifier);
      if (!identifierPattern.test(identifier)) return [];
      const comments = records(record(entry.comments).nodes);
      const author = record(entry.creator);
      return [{
        id: text(entry.id) || `linear:${identifier}`, provider: "linear", kind: "issue", identifier,
        title: text(entry.title), body: text(entry.description), url: text(entry.url), updatedAt: timestamp(entry.updatedAt),
        state: text(record(entry.state).name), author: text(author.displayName) || text(author.name), labels: names(record(entry.labels).nodes),
        commentCount: comments.length, comments: comments.map((comment) => ({
          author: text(record(comment.user).displayName) || text(record(comment.user).name),
          body: text(comment.body), createdAt: timestamp(comment.createdAt),
        })),
      }];
    });
  }

  async function jiraItems(input: ItemRequest, secrets: string[]): Promise<TrackerItem[]> {
    const config = await jiraCredentials();
    if (!config) throw new TrackerError(400, "Configure a Jira HTTPS origin, email and API token to read issues.");
    const origin = jiraOrigin(config.baseUrl);
    const addresses = await publicJiraAddresses(origin);
    const authorization = Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
    secrets.push(config.email, config.apiToken, `${config.email}:${config.apiToken}`, authorization);
    const response = await jiraSearch(origin, addresses, `Basic ${authorization}`, JSON.stringify({
      jql: jiraJql(input), maxResults: input.limit, fields: ["summary", "description", "status", "reporter", "labels", "updated", "comment"],
    }));
    return requiredList(record(response).issues, "jira").flatMap((entry): TrackerItem[] => {
      const identifier = text(entry.key);
      if (identifier.length > 64 || !jiraKey.test(identifier)) return [];
      const fields = record(entry.fields);
      const comments = record(fields.comment);
      const nodes = records(comments.comments);
      return [{
        id: text(entry.id) || `jira:${origin.host}:${identifier}`, provider: "jira", kind: "issue", identifier,
        title: text(fields.summary), body: jiraPlainText(fields.description).trim(), state: text(record(fields.status).name),
        author: text(record(fields.reporter).displayName), labels: names(fields.labels), url: `${origin.origin}/browse/${identifier}`,
        updatedAt: timestamp(fields.updated), commentCount: positiveInteger(comments.total) ?? nodes.length,
        comments: nodes.map((comment) => ({
          author: text(record(comment.author).displayName), body: jiraPlainText(comment.body).trim(), createdAt: timestamp(comment.created),
        })),
      }];
    });
  }

  return {
    async sources(value?: unknown): Promise<{ detectedProvider: "github" | "gitlab" | null; sources: TrackerSource[] }> {
      const scope = context(value === undefined ? {} : readInput(value));
      const origin = await readOrigin(scope);
      const remoteConfig = origin && await gitLabCredentials(origin).catch(() => undefined);
      const config = remoteConfig ?? await gitLabCredentials().catch(() => undefined);
      const gitlabOrigin = origin && (remoteConfig || (config && gitLabProject(origin, config.base) !== undefined) || /(?:^|\.)gitlab\./iu.test(origin.url.hostname)
        || await Promise.resolve().then(() => deps.gitLabClient?.projectForRemote(origin.url.href, origin.ssh)).catch(() => undefined));
      const githubOrigin = origin && !gitlabOrigin && githubRepository(origin) ? origin.url.hostname : undefined;
      const githubHost = githubOrigin ?? "github.com";
      const cli = { hostId: scope.hostId };
      const [github, gitlab, linearKey, jira] = await Promise.all([
        ready(cli, [...ghPrefix, "auth", "status", "--hostname", githubHost]),
        config ? true : ready(cli, gitlabCommand(["auth", "status", "--hostname", gitlabOrigin ? origin.url.host : "gitlab.com"])),
        Promise.resolve().then(() => deps.getLinearApiKey?.()).then((key) => !!key?.trim()).catch(() => false),
        (async () => {
          try {
            const config = await jiraCredentials();
            if (config) {
              await publicJiraAddresses(jiraOrigin(config.baseUrl));
              return source("jira", true, "Jira REST credentials are configured.");
            }
          } catch (error) {
            return source("jira", false, error instanceof TrackerError ? error.message : "Unable to read Jira settings.");
          }
          return source("jira", false, "Configure JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN.");
        })(),
      ]);
      const detectedProvider = gitlabOrigin ? "gitlab" : githubOrigin && (github || isGitHubHost(githubOrigin)) ? "github" : null;
      return { detectedProvider, sources: [
        source("github", github, github
          ? detectedProvider === "github" ? "Repository origin and GitHub CLI login detected." : "GitHub CLI login detected."
          : "Sign in with gh auth login on the selected host."),
        source("gitlab", gitlab, gitlab
          ? config ? "GitLab connector token configured." : "GitLab CLI login detected."
          : "Configure the GitLab connector or sign in with glab auth login on the selected host."),
        source("linear", linearKey, linearKey ? "Linear API key configured." : "Configure a Linear API key."),
        jira,
      ] };
    },

    async items(value: unknown): Promise<{ provider: TrackerProvider; sourceLabel: string; items: TrackerItem[] }> {
      const raw = readInput(value);
      const { provider } = raw;
      if (!isProvider(provider)) throw new TrackerError(400, "Invalid tracker provider");
      const input = itemRequest(raw);
      const secrets: string[] = [];
      const read = { github: githubItems, gitlab: gitlabItems, linear: linearItems, jira: jiraItems }[provider];
      try {
        const result = input.kind === "pr" && (provider === "linear" || provider === "jira") ? [] : await read(input, secrets);
        const redact = createTrackerTextRedactor(secrets);
        return { provider, sourceLabel: trackerLabels[provider], items: result.sort(byUpdated).slice(0, input.limit).map((item) => redactItem(item, redact)) };
      } catch (error) {
        // Never pass through CLI stderr, fetch errors or connector diagnostics to the phone.
        throw new TrackerError(error instanceof TrackerError ? error.status : 502,
          createTrackerTextRedactor(secrets)(error instanceof TrackerError ? error.message : `Unable to read ${trackerLabels[provider]} tracker items.`));
      }
    },
  };
}
