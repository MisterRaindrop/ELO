// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { observeReviewMessage, prepareReviewPaste, recordReviewPaste, refreshReviewReceipts, reviewWasSubmitted } from "./review-delivery";
import { addReviewComment, detectChangedReviewComments, getReviewCommentsStorageKey, loadReviewComments, markReviewCommentsStatus } from "./surfaces/CodeReviewCommentsStore";

const position = { identity: "original-record", offset: 100 };
const reply = { record: { available: true, ...position, cursor: JSON.stringify(position), events: [] } };
const user = (text: string, offset = 120, at?: string) => ({ kind: "user", text, offset, at });
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => reply) });
});
afterEach(() => vi.unstubAllGlobals());

it("requires the same complete prompt in a new user record from the original host/session and transcript", async () => {
  const id = crypto.randomUUID(), text = "fix the parser";
  const { created } = addReviewComment("h", "/r", { relativePath: "parser.ts", startLine: 1, endLine: 1, side: "modified", codeSnippet: "old", body: "fix" });
  const receipt = await prepareReviewPaste(id, "h", "s", text);
  recordReviewPaste(receipt);
  markReviewCommentsStatus("h", "/r", [created.id], "filled", id);
  const comments = () => loadReviewComments("h", "/r");
  await observeReviewMessage("h", "other", position.identity, user(text));
  await observeReviewMessage("other", "s", position.identity, user(text));
  await observeReviewMessage("h", "s", position.identity, user(text + " "));
  await observeReviewMessage("h", "s", "replaced-transcript", user(text));
  await observeReviewMessage("h", "s", position.identity, { ...user(text), kind: "assistant" });
  await observeReviewMessage("h", "s", position.identity, user(text, 40));
  await observeReviewMessage("h", "s", position.identity, user(text, 140, "2000-01-01T00:00:00Z"));
  expect(comments()[0].status).toBe("filled");
  expect(detectChangedReviewComments(comments(), "parser.ts", "manually changed")).toHaveLength(1);
  expect(comments()[0].status).toBe("filled");
  await observeReviewMessage("h", "s", position.identity, user(text));
  expect(reviewWasSubmitted(id)).toBe(true);
  expect(comments()[0].status).toBe("submitted");
  markReviewCommentsStatus("h", "/r", [created.id], "resolved");
  expect(comments()[0].status).toBe("resolved");
});

it("keeps both identical pending pastes filled, including on history replay", async () => {
  const first = crypto.randomUUID(), second = crypto.randomUUID(), text = "same review";
  for (const id of [first, second]) recordReviewPaste(await prepareReviewPaste(id, "h", "s", text));
  await observeReviewMessage("h", "s", position.identity, user(text));
  await observeReviewMessage("h", "s", position.identity, user(text, 999));
  expect([first, second].map(reviewWasSubmitted)).toEqual([false, false]);
});

it("does not confirm when the paste was rejected, the transcript boundary is missing, or user text was clipped", async () => {
  const id = crypto.randomUUID();
  await prepareReviewPaste(id, "h", "s", "rejected");
  await observeReviewMessage("h", "s", position.identity, user("rejected"));
  expect(reviewWasSubmitted(id)).toBe(false);
  vi.stubGlobal("moshi", { invoke: vi.fn(async () => ({ pane: false })) });
  const missing = crypto.randomUUID();
  recordReviewPaste(await prepareReviewPaste(missing, "h", "s", "unknown record"));
  await observeReviewMessage("h", "s", position.identity, user("unknown record"));
  expect(reviewWasSubmitted(missing)).toBe(false);
  expect(await prepareReviewPaste(crypto.randomUUID(), "h", "s", "a".repeat(24_000))).toBeUndefined();
});

it("checks the transcript after submission in the terminal while Chat is closed", async () => {
  const id = crypto.randomUUID(), text = "terminal review";
  const invoke = vi.fn(async (_channel: string, request: { positionOnly?: boolean }) => request.positionOnly ? reply : {
    record: { ...reply.record, events: [{ ...user(text), kind: "assistant" }, user(text)] },
  });
  vi.stubGlobal("moshi", { invoke });
  recordReviewPaste(await prepareReviewPaste(id, "h2", "s2", text));
  const session = { hostId: "h2", id: "s2", runtimeState: "idle" as const, hookState: { seq: 4, state: "working" as const, paneId: "p", event: "UserPromptSubmit" } };
  await refreshReviewReceipts([session]);
  expect(reviewWasSubmitted(id)).toBe(true);
  await refreshReviewReceipts([{ ...session, hookState: { ...session.hookState, seq: 5, event: "Stop" } }]);
  expect(invoke).toHaveBeenCalledTimes(2); // Capture position, then verify the user record.
});

it("treats old sent records as filled and preserves explicitly resolved comments", () => {
  const key = getReviewCommentsStorageKey("h", "/r");
  const entry = { id: "one", body: "check", relativePath: "parser.ts" };
  localStorage.setItem(key, JSON.stringify([{ ...entry, status: "sent" }, { ...entry, id: "two", status: "resolved", resolvedAt: 5 }]));
  expect(loadReviewComments("h", "/r").map(item => item.status)).toEqual(["filled", "resolved"]);
});
