// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A linked pull request's live state for an item's chip (Orca's use-bot-item-live-pr / bot-work-pr-*):
// read through the host's own `gh` (`gh pr view <url>`), only ever reading, and kept for a minute so a
// list of chips asks GitHub once. A GitLab merge request is read the same way through the GitLab host's
// saved token (connectors), when there is one.
import type { HostRecord } from "../../shared/contracts";
import { parseMergeRequestRef, parsePullRequestRef, type BotItemPullRequestRead, type BotItemPullRequestState } from "../../shared/bot-items";
import { isBrokenCheck } from "../../shared/orca/source-control/pr-checks";
import { describeGhFailure, parsePullRequestView } from "../workbench/git-actions/GitHubCliService";
import type { HostCommandOptions, HostCommandResult } from "../workbench/git-actions/host-command";

/** gh never asks anything, never checks for updates and prints no colours or spinners. */
const GH = ["env", "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_SPINNER_DISABLED=1", "NO_COLOR=1", "CLICOLOR=0", "gh"] as const;
const FIELDS = "number,title,url,state,isDraft,reviewDecision,statusCheckRollup";
/** What an older gh knows. */
const FIELDS_BASIC = "number,title,url,state,isDraft,statusCheckRollup";
const FRESH_MS = 60_000;
/** A failed read is tried again sooner. */
const FAILED_MS = 15_000;

export interface BotItemPullRequestOptions {
  commands: { run(host: HostRecord, options: HostCommandOptions): Promise<HostCommandResult> };
  /** The host whose gh reads pull requests: this Mac. */
  host(): Promise<HostRecord | undefined> | HostRecord | undefined;
  /** GitLab merge requests, through the connectors' saved token for their host. */
  gitlab?: { mergeRequest(url: string): Promise<BotItemPullRequestRead> };
  now?: () => number;
}

export class BotItemPullRequests {
  private readonly cache = new Map<string, { at: number; read: BotItemPullRequestRead }>();
  private readonly reading = new Map<string, Promise<BotItemPullRequestRead>>();

  constructor(private readonly options: BotItemPullRequestOptions) {}

  read(value: unknown): Promise<BotItemPullRequestRead> {
    const pr = typeof value === "string" ? parsePullRequestRef(value) : null;
    const mr = !pr && typeof value === "string" && this.options.gitlab ? parseMergeRequestRef(value) : null;
    const ref = pr ?? mr;
    if (!ref) return Promise.resolve({ ok: false, reason: "unsupported", message: this.options.gitlab ? "只能读取 GitHub 的 PR 和 GitLab 的 MR。" : "只能读取 GitHub 的 PR。" });
    const now = this.now();
    const cached = this.cache.get(ref.url);
    if (cached && now - cached.at < (cached.read.ok ? FRESH_MS : FAILED_MS)) return Promise.resolve(cached.read);
    const running = this.reading.get(ref.url);
    if (running) return running;
    const read = (mr ? this.options.gitlab!.mergeRequest(ref.url) : this.fetch(ref.url)).then((result) => {
      this.cache.set(ref.url, { at: this.now(), read: result });
      return result;
    }).finally(() => this.reading.delete(ref.url));
    this.reading.set(ref.url, read);
    return read;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async fetch(url: string): Promise<BotItemPullRequestRead> {
    const host = await this.options.host();
    if (!host) return { ok: false, reason: "unavailable", message: "找不到这台 Mac 的主机记录，读不了 PR。" };
    try {
      const run = (fields: string): Promise<HostCommandResult> => this.options.commands.run(host, {
        cwd: "/", argv: [...GH, "pr", "view", url, "--json", fields], login: true, timeoutMs: 30_000, outputLimitBytes: 2 * 1024 * 1024,
      });
      let result = await run(FIELDS);
      if (result.exitCode !== 0 && /Unknown JSON field/iu.test(result.stderr)) result = await run(FIELDS_BASIC);
      if (result.exitCode !== 0) return { ok: false, reason: "unavailable", message: describeGhFailure(result, "读取 PR") };
      return { ok: true, pr: pullRequestState(result.stdout, this.now()) };
    } catch (error) {
      return { ok: false, reason: "unavailable", message: error instanceof Error ? error.message : String(error) };
    }
  }
}

/** What `gh pr view --json` printed, as a chip shows it. */
export function pullRequestState(stdout: string, checkedAt: number): BotItemPullRequestState {
  const view = parsePullRequestView(stdout);
  const checks = view.checks.some(isBrokenCheck) ? "failure"
    : view.checks.some((check) => check.conclusion === "pending" || check.status !== "completed") ? "pending"
      : view.checks.length > 0 ? "success" : "none";
  const decision = view.reviewDecision?.toUpperCase();
  return {
    url: view.url,
    number: view.number,
    title: view.title,
    state: view.state === "open" && view.isDraft ? "draft" : view.state,
    checks,
    review: decision === "APPROVED" ? "approved" : decision === "CHANGES_REQUESTED" ? "changes_requested" : decision === "REVIEW_REQUIRED" ? "review_required" : null,
    checkedAt,
  };
}
