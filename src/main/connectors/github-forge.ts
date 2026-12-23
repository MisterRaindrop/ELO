// A linked GitHub pull request through this Mac's gh: what the event poller reads (state, comments,
// inline review comments, reviews, broken checks on the head) and the one write, a Bot's reply posted as
// a PR comment — only when the Bot's settings allow it. Never anything else.
import { forgeLogin, type GitHubAccountBinding } from "../../shared/bot-connectors";
import { parsePullRequestRef } from "../../shared/bot-items";
import { isBrokenCheck, mapStatusCheckRollupEntry } from "../../shared/orca/source-control/pr-checks";
import { describeGhFailure, parsePullRequestView } from "../workbench/git-actions/GitHubCliService";
import type { GitHubCli } from "./github-cli";
import type { ForgeComment, ForgeSnapshot } from "./forge-snapshot";

const FIELDS = "number,title,url,state,isDraft,headRefOid,statusCheckRollup,comments,reviews";
const FIELDS_BASIC = "number,title,url,state,isDraft,statusCheckRollup,comments,reviews";
/** GitHub's comment limit is 65,536 characters. */
export const GITHUB_COMMENT_MAX = 60_000;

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
  const login = forgeLogin(text(record(value).login));
  if (!login) return null;
  const name = text(record(value).name).trim();
  return { login, ...(name ? { name: name.slice(0, 100) } : {}) };
}

/** What `gh pr view --json …,comments,reviews` printed, as comments with stable ids. */
export function githubViewComments(stdout: string): ForgeComment[] {
  const view = record(JSON.parse(stdout));
  const comments = (Array.isArray(view.comments) ? view.comments : []).map((entry): ForgeComment | null => {
    const comment = record(entry);
    const url = text(comment.url);
    const number = /#issuecomment-(\d+)$/u.exec(url)?.[1];
    const id = number ? `issuecomment-${number}` : text(comment.id) ? `comment-${text(comment.id)}` : "";
    return id ? { id, kind: "comment", author: author(comment.author), body: text(comment.body), url: url || null, at: time(comment.createdAt) } : null;
  });
  const reviews = (Array.isArray(view.reviews) ? view.reviews : []).map((entry): ForgeComment | null => {
    const review = record(entry);
    const id = text(review.id);
    return id ? {
      id: `review-${id}`, kind: "review", author: author(review.author), body: text(review.body), url: null, at: time(review.submittedAt),
      ...(text(review.state) ? { reviewState: text(review.state).toUpperCase() } : {}),
    } : null;
  });
  return [...comments, ...reviews].filter((comment): comment is ForgeComment => comment !== null);
}

/** What `gh api repos/{repo}/pulls/{n}/comments` printed: inline review comments. */
export function githubReviewComments(stdout: string): ForgeComment[] {
  let list: unknown;
  try {
    list = JSON.parse(stdout);
  } catch {
    return [];
  }
  return (Array.isArray(list) ? list : []).flatMap((entry): ForgeComment[] => {
    const comment = record(entry);
    const id = typeof comment.id === "number" ? comment.id : null;
    if (id === null) return [];
    return [{
      id: `reviewcomment-${id}`, kind: "review_comment", author: author(comment.user), body: text(comment.body), url: text(comment.html_url) || null,
      at: time(comment.created_at), ...(text(comment.path) ? { path: text(comment.path) } : {}),
    }];
  });
}

/**
 * A chosen account's token goes only to that account's own host: a PR on any other host (another
 * Enterprise server, or one a link merely claims) is refused before gh runs.
 */
export function assertAccountHost(account: GitHubAccountBinding | null, host: string): void {
  if (account && account.host.toLowerCase() !== host.toLowerCase()) {
    throw new Error(`这个 Bot 选的 GitHub 账号 ${account.user} 在 ${account.host} 上，不能拿它去访问 ${host} 上的 PR。`);
  }
}

export class GitHubForge {
  constructor(private readonly gh: Pick<GitHubCli, "run">) {}

  async snapshot(url: string, account: GitHubAccountBinding | null): Promise<ForgeSnapshot> {
    const ref = parsePullRequestRef(url);
    if (!ref) throw new Error("不是 GitHub 的 PR");
    const host = new URL(ref.url).host.toLowerCase();
    assertAccountHost(account, host);
    let view = await this.gh.run(["pr", "view", ref.url, "--json", FIELDS], { account });
    if (view.exitCode !== 0 && /Unknown JSON field/iu.test(view.stderr)) view = await this.gh.run(["pr", "view", ref.url, "--json", FIELDS_BASIC], { account });
    if (view.exitCode === 4) throw new Error(`gh 里没有 ${account?.user}@${account?.host} 这个账号。`);
    if (view.exitCode !== 0) throw new Error(describeGhFailure(view, "读取 PR"));
    const pr = parsePullRequestView(view.stdout);
    const raw = record(JSON.parse(view.stdout));
    const head = text(raw.headRefOid) || "head";
    const runs: Record<string, unknown>[] = [], statuses: Record<string, unknown>[] = [];
    for (const entry of Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : []) {
      const value = record(entry);
      if (value.__typename === "StatusContext" || (value.context !== undefined && value.name === undefined)) statuses.push(value);
      else runs.push(value);
    }
    // As in parsePullRequestView, even a passing or queued run shadows the same legacy context.
    const runNames = new Set(runs.map((run) => run.name));
    const failures = [...runs, ...statuses.filter((status) => !runNames.has(status.context))].flatMap((value) => {
      const check = mapStatusCheckRollupEntry(value);
      if (!check || !isBrokenCheck(check)) return [];
      const runIdentity = [value.id, value.databaseId, value.completedAt, value.detailsUrl, value.targetUrl]
        .find((value) => (typeof value === "string" && value.length > 0) || typeof value === "number");
      return [{ key: `${head}:${check.name}${runIdentity === undefined ? "" : `:${runIdentity}`}`, name: check.name }];
    });
    const api = ["api", ...(host === "github.com" ? [] : ["--hostname", host]), `repos/${ref.repo}/pulls/${ref.number}/comments?per_page=50&sort=created&direction=desc`];
    const inline = await this.gh.run(api, { account });
    const reviewComments = inline.exitCode === 0 ? githubReviewComments(inline.stdout) : [];
    return {
      source: "github",
      ref: ref.url,
      place: `${ref.repo}#${ref.number}`,
      host,
      title: pr.title,
      state: pr.state,
      comments: [...githubViewComments(view.stdout), ...reviewComments],
      failures,
    };
  }

  /** Posts `body` as a comment on the PR; returns its id (`issuecomment-123`) when gh printed its URL. */
  async comment(url: string, body: string, account: GitHubAccountBinding | null): Promise<string | null> {
    const ref = parsePullRequestRef(url);
    if (!ref) throw new Error("不是 GitHub 的 PR");
    assertAccountHost(account, new URL(ref.url).host);
    const result = await this.gh.run(["pr", "comment", ref.url, "--body-file", "-"], { account, stdin: body.slice(0, GITHUB_COMMENT_MAX) });
    if (result.exitCode !== 0) throw new Error(describeGhFailure(result, "发到 PR"));
    const number = /#issuecomment-(\d+)/u.exec(result.stdout)?.[1];
    return number ? `issuecomment-${number}` : null;
  }
}
