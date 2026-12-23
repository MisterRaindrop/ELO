import { describe, expect, it } from "vitest";
import { isSafeBranchName, normalizeGitActionsSettings, type PullRequestCheck } from "../../git-actions";
import { cleanGeneratedText, renderCommandTemplate, splitGeneratedCommitMessage, truncateDiffForPrompt } from "./commit-message-prompt";
import { planCustomCommand, tokenizeCustomCommandTemplate } from "./custom-command";
import { isBrokenCheck, mapStatusCheckRollupEntry, parseActionsIds, sliceCheckLogTail } from "./pr-checks";
import { resolvePullRequestState, reviewThreadLocation } from "./pr-comments";
import { parseGeneratedPullRequestFields } from "./pull-request-generation";

describe("Orca's source-control prompts and parsing, as Moshi uses them", () => {
  it("shares a diff budget fairly between files and says what it cut", () => {
    const huge = `diff --git a/gen.json b/gen.json\n${"+x\n".repeat(50_000)}`;
    const small = "diff --git a/app.ts b/app.ts\n+const fixed = true;\n";
    const cut = truncateDiffForPrompt(`${huge}\n${small}`, 10_000);
    expect(cut.length).toBeLessThanOrEqual(10_000);
    expect(cut).toContain("+const fixed = true;");
    expect(cut).toMatch(/diff truncated, \d+ bytes omitted/u);
    expect(truncateDiffForPrompt(small, 10_000)).toBe(small);
  });

  it("renders a template's own variables once and leaves unknown or inherited names as written", () => {
    expect(renderCommandTemplate("{basePrompt} {{ branch }} {constructor} {missing}", { basePrompt: "P {branch}", branch: "main" }))
      .toBe("P {branch} main {constructor} {missing}");
  });

  it("cleans an Agent's answer into a commit subject and body", () => {
    expect(splitGeneratedCommitMessage("Thinking...\n<think>hmm</think>\n```text\n- Fix login.\n\nBecause it broke\n```").message)
      .toBe("Fix login\n\nBecause it broke");
    expect(splitGeneratedCommitMessage("   ").message).toBe("Update project files");
    expect(cleanGeneratedText("1. Add docs")).toBe("Add docs");
  });

  it("reads the pull request JSON, falling back to the current values", () => {
    const fallback = { base: "main", currentTitle: "Old", currentBody: "Body", currentDraft: false };
    expect(parseGeneratedPullRequestFields("```json\n{\"title\":\"New.\",\"draft\":true}\n```", fallback)).toEqual({ base: "main", title: "New", body: "Body", draft: true });
    expect(() => parseGeneratedPullRequestFields("no json here", fallback)).toThrow();
    expect(() => parseGeneratedPullRequestFields("[1,2]", fallback)).toThrow();
  });

  it("groups a custom command into exact argv words without a shell", () => {
    expect(tokenizeCustomCommandTemplate("ollama run 'llama 3' \"a\\\"b\" $HOME `id`")).toEqual({ ok: true, tokens: ["ollama", "run", "llama 3", "a\"b", "$HOME", "`id`"] });
    expect(tokenizeCustomCommandTemplate("echo 'open")).toEqual({ ok: false, error: "unclosed-quote" });
    expect(planCustomCommand("A=1 tool --p={prompt}", "hi $(x)")).toEqual({ ok: true, binary: "tool", args: ["--p=hi $(x)"], env: { A: "1" }, stdinPayload: null });
    expect(planCustomCommand("tool -q", "hi")).toEqual({ ok: true, binary: "tool", args: ["-q"], env: {}, stdinPayload: "hi" });
    expect(planCustomCommand("A=1", "hi")).toEqual({ ok: false, error: "no-binary" });
    // A shell or interpreter never gets the prompt (the diff) as an argument, only on stdin.
    expect(planCustomCommand("bash -c {prompt}", "$(id)")).toEqual({ ok: false, error: "prompt-to-interpreter" });
    expect(planCustomCommand("nice -n 5 /usr/bin/python3 -c {prompt}", "x")).toEqual({ ok: false, error: "prompt-to-interpreter" });
    expect(planCustomCommand("bash -c 'my-agent'", "x")).toMatchObject({ ok: true, stdinPayload: "x" });
    expect(planCustomCommand("ollama run llama3.1 {prompt}", "x")).toMatchObject({ ok: true, args: ["run", "llama3.1", "x"] });
  });

  it("maps gh's check rollup as Orca maps GitHub's checks", () => {
    expect(parseActionsIds("https://github.com/o/r/actions/runs/12/job/34?pr=1")).toEqual({ runId: 12, jobId: 34 });
    expect(parseActionsIds("https://ci.example.com/x")).toEqual({});
    const run = mapStatusCheckRollupEntry({ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "STARTUP_FAILURE", detailsUrl: "" });
    expect(run).toEqual({ name: "build", status: "completed", conclusion: "failure", url: null });
    expect(mapStatusCheckRollupEntry({ __typename: "CheckRun", name: "q", status: "WAITING", conclusion: null })).toMatchObject({ status: "queued", conclusion: "pending" });
    expect(mapStatusCheckRollupEntry({ __typename: "StatusContext", context: "ci", state: "PENDING" })).toMatchObject({ status: "queued", conclusion: "pending" });
    expect(isBrokenCheck({ conclusion: "timed_out" })).toBe(true);
    expect(isBrokenCheck({ conclusion: "action_required" })).toBe(false);
  });

  it("keeps the end of a job log and its earlier errors within 16 KiB, without terminal escapes", () => {
    const lines = ["\u001b[31m##[error]first failure\u001b[0m", ...Array.from({ length: 500 }, (_, index) => `line ${index} ${"y".repeat(100)}`), "last line"];
    const tail = sliceCheckLogTail(lines.join("\r\n"));
    expect(new TextEncoder().encode(tail).byteLength).toBeLessThanOrEqual(16 * 1024);
    expect(tail).toContain("##[error]first failure");
    expect(tail).toContain("… earlier errors …");
    expect(tail.endsWith("last line")).toBe(true);
    expect(tail).not.toContain("\u001b");
  });

  it("says what a pull request's state comes to", () => {
    const base = { state: "open" as const, isDraft: false, checks: [] as PullRequestCheck[] };
    const failed: PullRequestCheck = { name: "t", status: "completed", conclusion: "failure", url: null };
    expect(resolvePullRequestState({ ...base, state: "merged" })).toBe("merged");
    expect(resolvePullRequestState({ ...base, isDraft: true })).toBe("draft");
    expect(resolvePullRequestState({ ...base, reviewDecision: "CHANGES_REQUESTED" })).toBe("changes_requested");
    expect(resolvePullRequestState({ ...base, mergeable: "CONFLICTING" })).toBe("conflicts");
    expect(resolvePullRequestState({ ...base, mergeStateStatus: "UNSTABLE", checks: [failed] })).toBe("checks_failed");
    expect(resolvePullRequestState({ ...base, mergeStateStatus: "CLEAN" })).toBe("mergeable");
    expect(reviewThreadLocation({ path: "a.ts", line: 9, startLine: 3 })).toBe("a.ts:3-9");
  });

  it("checks settings and branch names that reach argv", () => {
    expect(normalizeGitActionsSettings({ enabled: false, actions: { commitMessage: { agent: "rm" } } })).toMatchObject({
      enabled: false, actions: { commitMessage: { agent: "claude", commandInputTemplate: "{basePrompt}" } },
    });
    for (const name of ["main", "feature/login", "release-1.2", "中文分支"]) expect(isSafeBranchName(name), name).toBe(true);
    for (const name of ["-f", "--upload-pack=x", "a..b", "a b", "a:b", "a~1", "x.lock", "", "a//b", "a\nb"]) {
      expect(isSafeBranchName(name), name).toBe(false);
    }
  });
});
