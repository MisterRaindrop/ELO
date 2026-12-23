// What Moshi reads of a linked pull request or merge request to notice new events: its state, its
// comments (PR comments, inline review comments, reviews; MR notes), and the checks or pipeline on its
// head. Comparing two reads gives the events: new comments, newly failed checks, merged or closed. The
// first read of a PR or MR is only remembered, so linking an old one doesn't replay its history.
import type { ForgeSource } from "../../shared/bot-connectors";

export type ForgeCommentKind = "comment" | "review_comment" | "review";

export type ForgeComment = {
  /** Stable per forge: `issuecomment-123`, `review-9`, `reviewcomment-77`, `note-5`. */
  id: string;
  kind: ForgeCommentKind;
  author: { login: string; name?: string } | null;
  body: string;
  url: string | null;
  at: number;
  /** A review's verdict: APPROVED, CHANGES_REQUESTED, COMMENTED. */
  reviewState?: string;
  /** An inline comment's file. */
  path?: string;
};

export type ForgeSnapshot = {
  source: ForgeSource;
  /** The PR's or MR's web URL. */
  ref: string;
  /** `owner/repo#41` or `group/project!12`. */
  place: string;
  host: string;
  title: string;
  state: "open" | "merged" | "closed";
  comments: ForgeComment[];
  /** Failures on the head, each with a key that is new for a new run: `sha:check` or `pipeline:42`. */
  failures: Array<{ key: string; name: string }>;
};

export type ForgeEventKind = ForgeCommentKind | "check_failed" | "merged" | "closed";

export type ForgeEvent = {
  kind: ForgeEventKind;
  source: ForgeSource;
  ref: string;
  place: string;
  host: string;
  title: string;
  /** Who did it; null for the repo's own events (checks, merges). */
  author: { login: string; name?: string } | null;
  /** What they wrote, or the failed checks' names. Untrusted. */
  text: string;
  url: string | null;
  at: number;
  reviewState?: string;
  path?: string;
};

export type ForgeWatchState = {
  /** Comment ids seen, newest last. */
  seen: string[];
  /** Failure keys already told. */
  failures: string[];
  state: "open" | "merged" | "closed";
};

const SEEN_KEPT = 1_000;
const FAILURES_KEPT = 200;

/** Moshi's mark on what it posts, so its own replies never count as new comments. */
export const MOSHI_REPLY_MARKER = "<!-- moshi-bot-reply -->";

/** The events between the last read and this one, and what to remember. No events on a first read. */
export function forgeEvents(previous: ForgeWatchState | undefined, snapshot: ForgeSnapshot, now: number = Date.now(), posted: (id: string) => boolean = () => false): { events: ForgeEvent[]; next: ForgeWatchState } {
  const next: ForgeWatchState = {
    seen: [...new Set([...(previous?.seen ?? []), ...snapshot.comments.map((comment) => comment.id)])].slice(-SEEN_KEPT),
    failures: [...new Set([...(previous?.failures ?? []), ...snapshot.failures.map((failure) => failure.key)])].slice(-FAILURES_KEPT),
    state: snapshot.state,
  };
  if (!previous) return { events: [], next };
  const base = { source: snapshot.source, ref: snapshot.ref, place: snapshot.place, host: snapshot.host, title: snapshot.title };
  const seen = new Set(previous.seen);
  const events: ForgeEvent[] = snapshot.comments
    .filter((comment) => !seen.has(comment.id) && !comment.body.includes(MOSHI_REPLY_MARKER) && !posted(comment.id))
    // An approval or a comment-only review with no words is only a click: inline comments carry its words.
    .filter((comment) => comment.kind !== "review" || comment.body.trim() !== "" || comment.reviewState === "CHANGES_REQUESTED" || comment.reviewState === "APPROVED")
    .sort((a, b) => a.at - b.at)
    .map((comment) => ({
      ...base, kind: comment.kind, author: comment.author, text: comment.body, url: comment.url, at: comment.at,
      ...(comment.reviewState ? { reviewState: comment.reviewState } : {}), ...(comment.path ? { path: comment.path } : {}),
    }));
  const told = new Set(previous.failures);
  const failed = snapshot.failures.filter((failure) => !told.has(failure.key));
  if (failed.length && snapshot.state === "open") {
    events.push({ ...base, kind: "check_failed", author: null, text: [...new Set(failed.map((failure) => failure.name))].join("、"), url: snapshot.ref, at: now });
  }
  if (previous.state === "open" && snapshot.state !== "open") {
    events.push({ ...base, kind: snapshot.state === "merged" ? "merged" : "closed", author: null, text: "", url: snapshot.ref, at: now });
  }
  return { events, next };
}
