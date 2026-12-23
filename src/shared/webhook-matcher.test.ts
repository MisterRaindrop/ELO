import { describe, expect, it } from "vitest";
import { matchesWebhookCall, parseWebhookFilters, webhookCallSubject, webhookFilterMiss, webhookFiltersProblem, webhookPicks } from "./webhook-matcher";

const call = {
  headers: { "x-github-event": "pull_request" },
  body: { action: "opened", number: 42, labels: [{ name: "bug" }, { name: "p1" }], pull_request: { title: "Fix login", draft: false } },
};

describe("webhook filters", () => {
  it("passes a call that meets every clause, contains= and subject=", () => {
    const filters = parseWebhookFilters({
      where: [{ path: "body.action", op: "in", values: ["opened", "reopened"] }, { path: "headers.X-GitHub-Event", op: "=", values: ["pull_request"] }, { path: "body.labels[1].name", op: "=", values: ["p1"] }],
      textContains: "LOGIN",
      subjectFrom: "body.number",
      subject: "42",
    });
    expect(matchesWebhookCall(filters, call)).toBe(true);
    expect(webhookCallSubject(filters, call)).toBe("42");
  });

  it("says which clause an ignored call did not meet, and what it had", () => {
    expect(webhookFilterMiss({ where: [{ path: "body.action", op: "=", values: ["closed"] }] }, call)).toBe("不满足 body.action = “closed”（实际：“opened”）");
    expect(webhookFilterMiss({ where: [{ path: "body.missing", op: "exists" }] }, call)).toBe("不满足 body.missing exists（实际：没有这个字段）");
    expect(webhookFilterMiss({ textContains: "deploy" }, call)).toBe("内容里没有“deploy”");
    expect(webhookFilterMiss({ subjectFrom: "body.number", subject: "7" }, call)).toBe("主题不是“7”（实际：“42”）");
  });

  it("compares numbers as JSON numbers only, and matches any item of a list", () => {
    expect(matchesWebhookCall({ where: [{ path: "body.number", op: "=", values: ["42.0"] }] }, call)).toBe(true);
    expect(matchesWebhookCall({ where: [{ path: "body.labels", op: "contains", values: ["BU"] }] }, { headers: {}, body: { labels: ["bug"] } })).toBe(true);
  });

  it("never reads what an object inherits, and refuses such paths when saved", () => {
    expect(webhookFiltersProblem({ where: [{ path: "body.__proto__.x", op: "exists" }] })).toMatch(/不是有效的路径/u);
    expect(webhookFiltersProblem({ where: [{ path: "query.x", op: "exists" }] })).toMatch(/不是有效的路径/u);
    expect(webhookFiltersProblem({ where: [{ path: "body.a", op: "=", values: [] }] })).toMatch(/一个值/u);
    expect(webhookFiltersProblem({ subject: "x" })).toMatch(/主题在哪个字段/u);
    expect(() => parseWebhookFilters({ where: [{ path: "body.a", op: "~", values: ["x"] }] })).toThrow(/条件只能用/u);
  });

  it("picks fields in order, skipping missing ones", () => {
    expect(webhookPicks({ pick: ["body.pull_request.title", "body.nope", "body.number"] }, call)).toEqual([
      { path: "body.pull_request.title", value: "Fix login" },
      { path: "body.number", value: 42 },
    ]);
  });
});
