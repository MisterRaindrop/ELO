// Linear's GraphQL API with a personal API key of the user's: only https://api.linear.app/graphql, never
// following a redirect. The key comes from the Keychain per call and appears in no error. What it reads:
// who the key is, the workspace's teams and people, and what changed since the last read (issues assigned
// to the people Bots follow, and new comments). The one write is a Bot's reply as a comment.
import type { LinearPersonView, LinearTeamView } from "../../shared/chat-connectors";
import { redactSecrets } from "../workbench/git-actions/host-command";
import { ChatServiceError, chatRequest, record, text } from "./chat-http";

export const LINEAR_ORIGIN = "https://api.linear.app";
/** Linear takes comments far longer; a reply is kept well below. */
export const LINEAR_COMMENT_MAX = 12_000;

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description: string;
  teamId: string;
  assigneeId: string | null;
  creator: LinearPersonView | null;
  updatedAt: number;
}

export interface LinearComment {
  id: string;
  body: string;
  url: string | null;
  createdAt: number;
  author: LinearPersonView | null;
  issue: { id: string; identifier: string; title: string; url: string; teamId: string; assigneeId: string | null };
}

function person(value: unknown): LinearPersonView | null {
  const user = record(value);
  const id = text(user.id);
  if (!/^[\w-]{1,100}$/u.test(id)) return null;
  return { id, name: redactSecrets(text(user.name)).slice(0, 100), displayName: redactSecrets(text(user.displayName)).slice(0, 100) };
}

function time(value: unknown): number {
  const at = Date.parse(text(value));
  return Number.isFinite(at) ? at : 0;
}

const POLL_QUERY = `query MoshiPoll($since: DateTimeOrDuration!, $users: [ID!]) {
  issues(first: 50, orderBy: updatedAt, filter: { updatedAt: { gt: $since }, assignee: { id: { in: $users } } }) {
    nodes { id identifier title url description updatedAt team { id } assignee { id } creator { id name displayName } }
  }
  comments(first: 100, orderBy: createdAt, filter: { createdAt: { gt: $since } }) {
    nodes { id body url createdAt user { id name displayName } issue { id identifier title url team { id } assignee { id } } }
  }
}`;

export class LinearClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async graphql(apiKey: string, query: string, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const { status, body } = await chatRequest({ fetch: this.fetcher, origin: LINEAR_ORIGIN, service: "Linear" }, `${LINEAR_ORIGIN}/graphql`, {
      method: "POST",
      headers: { authorization: apiKey, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const answer = record(body);
    const errors = Array.isArray(answer.errors) ? answer.errors.map(record) : [];
    const authFailed = status === 401 || errors.some((error) => /auth/iu.test(text(record(error.extensions).code)) || /authenticat/iu.test(text(error.message)));
    if (authFailed) throw new ChatServiceError("Linear 不认这个 API key（已撤销或复制错了）。", 401, "unauthorized");
    if (status === 429 || errors.some((error) => text(record(error.extensions).code) === "RATELIMITED")) throw new ChatServiceError("Linear 说请求太频繁，稍后再试。", 429, "ratelimited");
    if (status >= 400 && !errors.length) throw new ChatServiceError(`Linear 返回了 ${status}。`, status);
    if (errors.length) throw new ChatServiceError(`Linear 说：${redactSecrets(text(errors[0]!.message)).replace(/\s+/gu, " ").slice(0, 200) || "请求失败"}`, status);
    return record(answer.data);
  }

  /** Whose key it is and which workspace. */
  async whoami(apiKey: string): Promise<{ viewer: LinearPersonView; organization: { id: string; name: string; urlKey: string } }> {
    const data = await this.graphql(apiKey, "query MoshiWhoami { viewer { id name displayName } organization { id name urlKey } }");
    const viewer = person(data.viewer);
    const org = record(data.organization);
    if (!viewer || !/^[\w-]{1,100}$/u.test(text(org.id))) throw new ChatServiceError("Linear 没说这个 key 属于谁。");
    return { viewer, organization: { id: text(org.id), name: text(org.name) || text(org.urlKey), urlKey: text(org.urlKey).replace(/[^\w-]/gu, "").slice(0, 100) } };
  }

  /** The workspace's teams and active people, for choosing in a Bot's settings. */
  async directory(apiKey: string): Promise<{ teams: LinearTeamView[]; people: LinearPersonView[] }> {
    const data = await this.graphql(apiKey, "query MoshiDirectory { teams(first: 100) { nodes { id key name } } users(first: 250, filter: { active: { eq: true } }) { nodes { id name displayName } } }");
    const nodes = (value: unknown) => (Array.isArray(record(value).nodes) ? record(value).nodes as unknown[] : []);
    return {
      teams: nodes(data.teams).map(record).filter((team) => /^[\w-]{1,100}$/u.test(text(team.id))).map((team) => ({ id: text(team.id), key: text(team.key).slice(0, 20), name: text(team.name).slice(0, 100) })),
      people: nodes(data.users).map(person).filter((entry): entry is LinearPersonView => entry !== null),
    };
  }

  /** What changed after `since`: issues assigned to `users`, and every new comment. */
  async changes(apiKey: string, since: number, users: readonly string[]): Promise<{ issues: LinearIssue[]; comments: LinearComment[]; full: boolean }> {
    const data = await this.graphql(apiKey, POLL_QUERY, { since: new Date(since).toISOString(), users });
    const nodes = (value: unknown) => (Array.isArray(record(value).nodes) ? (record(value).nodes as unknown[]).map(record) : []);
    const issueNodes = nodes(data.issues);
    const commentNodes = nodes(data.comments);
    const issues = issueNodes.flatMap((issue): LinearIssue[] => {
      if (!/^[\w-]{1,100}$/u.test(text(issue.id)) || !/^https:\/\/linear\.app\//u.test(text(issue.url))) return [];
      return [{
        // Titles are kept and shown (items, links, requests): scrubbed here, before anything derives from them.
        id: text(issue.id), identifier: text(issue.identifier).slice(0, 40), title: redactSecrets(text(issue.title)).slice(0, 300), url: text(issue.url), description: text(issue.description),
        teamId: text(record(issue.team).id), assigneeId: text(record(issue.assignee).id) || null, creator: person(issue.creator), updatedAt: time(issue.updatedAt),
      }];
    });
    const comments = commentNodes.flatMap((comment): LinearComment[] => {
      const issue = record(comment.issue);
      if (!/^[\w-]{1,100}$/u.test(text(comment.id)) || !/^https:\/\/linear\.app\//u.test(text(issue.url))) return [];
      return [{
        id: text(comment.id), body: text(comment.body), url: /^https:\/\/linear\.app\//u.test(text(comment.url)) ? text(comment.url) : null, createdAt: time(comment.createdAt), author: person(comment.user),
        issue: { id: text(issue.id), identifier: text(issue.identifier).slice(0, 40), title: redactSecrets(text(issue.title)).slice(0, 300), url: text(issue.url), teamId: text(record(issue.team).id), assigneeId: text(record(issue.assignee).id) || null },
      }];
    });
    return { issues, comments, full: issueNodes.length >= 50 || commentNodes.length >= 100 };
  }

  /** Posts a comment on an issue; returns its id. */
  async comment(apiKey: string, issueId: string, body: string): Promise<string | null> {
    if (!/^[\w-]{1,100}$/u.test(issueId)) throw new ChatServiceError("Linear 问题编号无效。");
    const data = await this.graphql(apiKey, "mutation MoshiComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }", { input: { issueId, body: body.slice(0, LINEAR_COMMENT_MAX) } });
    const created = record(data.commentCreate);
    if (created.success !== true) throw new ChatServiceError("Linear 没有收下这条评论。");
    return text(record(created.comment).id) || null;
  }
}
