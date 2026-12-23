import { describe, expect, it, vi } from "vitest";
import { GitHubForge } from "./github-forge";
import { forgeEvents } from "./forge-snapshot";
import { ok } from "./connectors.test-support";

describe("GitHubForge CI run identity regression", () => {
  it.each([true, false])("gives check runs precedence over matching legacy contexts regardless of input order (%s)", async (statusesFirst) => {
    const statuses = ["pass", "queued", "fail", "external"].map((context) => ({ __typename: "StatusContext", context, state: "ERROR", id: `s-${context}` }));
    const runs = [
      { name: "pass", status: "COMPLETED", conclusion: "SUCCESS", id: "green" },
      { name: "queued", status: "QUEUED", id: "waiting" },
      { name: "fail", status: "COMPLETED", conclusion: "FAILURE", id: "red" },
    ];
    const run = vi.fn(async (args: readonly string[]) => args[0] === "api" ? ok("[]") : ok(JSON.stringify({
      number: 41, url: "https://github.com/acme/app/pull/41", state: "OPEN", headRefOid: "head",
      statusCheckRollup: statusesFirst ? [...statuses, ...runs] : [...runs, ...statuses],
    })));
    expect((await new GitHubForge({ run }).snapshot("acme/app#41", null)).failures).toEqual([
      { name: "fail", key: "head:fail:red" }, { name: "external", key: "head:external:s-external" },
    ]);
  });

  it.each(["id", "databaseId", "completedAt", "detailsUrl"])("distinguishes a failed rerun on the same head using %s", async (field) => {
    let runIdentity: string | number = field === "databaseId" ? 100 : "run-100";
    const run = vi.fn(async (args: readonly string[]) => args[0] === "api" ? ok("[]") : ok(JSON.stringify({
      number: 41, title: "Fix", url: "https://github.com/acme/app/pull/41", state: "OPEN", headRefOid: "same-head",
      statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE", [field]: runIdentity }],
    })));
    const forge = new GitHubForge({ run });
    const first = await forge.snapshot("acme/app#41", null);
    const baseline = forgeEvents(undefined, first).next;
    expect(forgeEvents(baseline, await forge.snapshot("acme/app#41", null)).events).toEqual([]);
    runIdentity = field === "databaseId" ? 101 : "run-101";
    const second = await forge.snapshot("acme/app#41", null);
    expect(second.failures[0]?.key).not.toBe(first.failures[0]?.key);
    expect(forgeEvents(baseline, second).events.map((entry) => entry.kind)).toEqual(["check_failed"]);
  });

  it("uses the stable ID before the URL and handles legacy status contexts", async () => {
    const run = vi.fn(async (args: readonly string[]) => args[0] === "api" ? ok("[]") : ok(JSON.stringify({
      number: 41, title: "Fix", url: "https://github.com/acme/app/pull/41", state: "OPEN", headRefOid: "head",
      statusCheckRollup: [
        { name: "test", status: "COMPLETED", conclusion: "FAILURE", id: "CR_1", databaseId: 9, completedAt: "time", detailsUrl: "url" },
        { context: "external", state: "ERROR", targetUrl: "https://ci.example/runs/10" },
        { name: "pass", status: "COMPLETED", conclusion: "SUCCESS", id: "CR_2" },
      ],
    })));
    expect((await new GitHubForge({ run }).snapshot("acme/app#41", null)).failures).toEqual([
      { key: "head:test:CR_1", name: "test" }, { key: "head:external:https://ci.example/runs/10", name: "external" },
    ]);
  });
});
