import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { BotItemPullRequests } from "./bot-item-pull-requests";

const host = { id: "mac", displayName: "本机" } as HostRecord;
const view = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  number: 41, title: "Fix login", url: "https://github.com/acme/app/pull/41", state: "OPEN", isDraft: false, reviewDecision: "APPROVED",
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
  ...overrides,
});

describe("BotItemPullRequests", () => {
  it("reads a PR through the host's gh, read only, and keeps it for a minute", async () => {
    let now = 1_000;
    const run = vi.fn(async () => ({ exitCode: 0, stdout: view(), stderr: "", truncated: false }));
    const prs = new BotItemPullRequests({ commands: { run }, host: () => host, now: () => now });
    const read = await prs.read("acme/app#41");
    expect(read).toEqual({ ok: true, pr: { url: "https://github.com/acme/app/pull/41", number: 41, title: "Fix login", state: "open", checks: "success", review: "approved", checkedAt: 1_000 } });
    expect(run).toHaveBeenCalledWith(host, expect.objectContaining({ cwd: "/", login: true, argv: expect.arrayContaining(["gh", "pr", "view", "https://github.com/acme/app/pull/41", "--json"]) }));
    // Only `gh pr view`: nothing that writes.
    const argv = (run.mock.calls[0] as unknown as [HostRecord, { argv: string[] }])[1].argv;
    expect(argv.slice(argv.indexOf("gh"), argv.indexOf("gh") + 3)).toEqual(["gh", "pr", "view"]);
    now += 30_000;
    await prs.read("https://github.com/acme/app/pull/41");
    expect(run).toHaveBeenCalledTimes(1);
    now += 31_000;
    await prs.read("https://github.com/acme/app/pull/41");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("names draft, merged, failing and running PRs", async () => {
    const outputs = [
      view({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: "" }], reviewDecision: "" }),
      view({ state: "MERGED", statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }], reviewDecision: "CHANGES_REQUESTED" }),
    ];
    const run = vi.fn(async () => ({ exitCode: 0, stdout: outputs.shift()!, stderr: "", truncated: false }));
    const prs = new BotItemPullRequests({ commands: { run }, host: () => host });
    expect(await prs.read("acme/app#1")).toMatchObject({ ok: true, pr: { state: "draft", checks: "pending", review: null } });
    expect(await prs.read("acme/app#2")).toMatchObject({ ok: true, pr: { state: "merged", checks: "failure", review: "changes_requested" } });
  });

  it("says what is wrong when gh cannot read, and never runs for a link that is not a GitHub PR", async () => {
    const run = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login", truncated: false }));
    const prs = new BotItemPullRequests({ commands: { run }, host: () => host });
    expect(await prs.read("acme/app#3")).toEqual({ ok: false, reason: "unavailable", message: expect.stringContaining("gh auth login") });
    expect(await prs.read("https://gitlab.com/g/p/-/merge_requests/1")).toMatchObject({ ok: false, reason: "unsupported" });
    expect(await prs.read("https://example.com; rm -rf /")).toMatchObject({ ok: false, reason: "unsupported" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks once for chips that read the same PR at the same time", async () => {
    let release: (value: { exitCode: number; stdout: string; stderr: string; truncated: boolean }) => void = () => undefined;
    const run = vi.fn(() => new Promise<{ exitCode: number; stdout: string; stderr: string; truncated: boolean }>((resolve) => { release = resolve; }));
    const prs = new BotItemPullRequests({ commands: { run }, host: () => host });
    const both = Promise.all([prs.read("acme/app#41"), prs.read("acme/app#41")]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    release({ exitCode: 0, stdout: view(), stderr: "", truncated: false });
    const [first, second] = await both;
    expect(first).toEqual(second);
  });
});
