import { describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import { MobileHandoff } from "./mobile-handoff";

type Options = ConstructorParameters<typeof MobileHandoff>[0];
type Transcript = NonNullable<Awaited<ReturnType<Options["readSessionTranscript"]>>>;
const session = { id: "source", hostID: "mac", name: "Fix resolver", directory: "/work/repo", agentType: "codex" };
const launch = { hostId: "mac", directory: "/work/repo", kind: "issue", number: 123, title: "Fix lookup" };

function fixture(entries: Transcript["entries"] = [], options: Partial<Options> = {}) {
  const createSession = vi.fn<Options["createSession"]>().mockResolvedValue({ sessionId: "new" });
  const readSessionTranscript = vi.fn<Options["readSessionTranscript"]>().mockResolvedValue({ agent: "codex", entries });
  return { createSession, readSessionTranscript,
    handoff: new MobileHandoff({ snapshot: () => ({ sessions: [session] }), createSession, readSessionTranscript, ...options }),
  };
}

describe("mobile thread summaries", () => {
  it("summarizes user requests, tool paths, git changes, and the latest nonblank conclusion", async () => {
    const readGitContext = vi.fn().mockResolvedValue({ branch: "fix/resolver", changedFiles: ["src/resolver.ts", "src/resolver.ts", "README.md"] });
    const { handoff, readSessionTranscript } = fixture([
      { id: "u1", kind: "user", text: "Fix the name resolver." },
      { id: "u2", kind: "user", text: "Old follow-up" },
      { id: "t1", kind: "tool", name: "Read", text: '{"file_path":"src/resolver.ts"}' },
      { id: "t2", kind: "tool", name: "mcp__repo__read_file", text: '{"path":"src/config.ts"}' },
      { id: "t3", kind: "tool", name: "apply_patch", text: "*** Begin Patch\n*** Update File: src/resolver.ts\n*** Add File: src/test.ts\n*** End Patch" },
      { id: "t4", kind: "tool", name: "exec_command", text: '{"workdir":"/tmp","cmd":"make"}' },
      { id: "u3", kind: "user", text: "Check aliases" },
      { id: "a1", kind: "assistant", text: "Still investigating" },
      { id: "u4", kind: "user", text: "Add tests" },
      { id: "u5", kind: "user", text: "Use the existing fixture" },
      { id: "a2", kind: "assistant", text: "Tests pass. Ready for review." },
      { id: "a3", kind: "assistant", text: "\n " },
      { id: "r1", kind: "result", text: "A tool result is not a conclusion." },
    ], { readGitContext });
    const result = await handoff.summarizeThread({ sessionId: session.id });
    expect(result).toMatchObject({ sessionId: session.id, sessionName: session.name, directory: session.directory,
      branch: "fix/resolver", changedFiles: ["src/resolver.ts", "README.md"], latestConclusion: "Tests pass. Ready for review.",
    });
    expect(result.summary).toContain("Fix the name resolver.");
    expect(result.summary).toContain("- src/resolver.ts (edited)\n- src/config.ts (read)\n- src/test.ts (edited)");
    expect(result.summary).toContain("- Check aliases\n- Add tests\n- Use the existing fixture");
    for (const omitted of ["Old follow-up", "Still investigating", "/tmp", "A tool result"]) expect(result.summary).not.toContain(omitted);
    expect(readSessionTranscript).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(readGitContext).toHaveBeenCalledExactlyOnceWith(session.hostID, session.directory);
  });

  it("bounds the summary and falls back to deduplicated tool edits if git is unavailable", async () => {
    const edits = Array.from({ length: 20 }, (_, index) => ({ id: `t${index}`, kind: "tool", name: "Edit", text: JSON.stringify({ path: `src/file${index}.ts` }) }));
    const { handoff } = fixture([
      ...edits, edits[1],
      { id: "u", kind: "user", text: "start".repeat(1000) },
      { id: "a", kind: "assistant", text: "done".repeat(1000) },
    ], { readGitContext: vi.fn().mockRejectedValue(new Error("No git repository")) });
    const result = await handoff.summarizeThread({ sessionId: "source" });
    expect(result.branch).toBe("");
    expect(result.summary.length).toBeLessThanOrEqual(3000);
    expect(result.latestConclusion.length).toBeLessThanOrEqual(800);
    expect(result.summary).toContain(result.latestConclusion);
    expect(result.changedFiles).toEqual(edits.slice(0, 15).map((_, index) => `src/file${index}.ts`));
    expect(result.summary).not.toContain("src/file15.ts");
  });

  it("handles missing transcript metadata or working directory and rejects missing sessions with 404", async () => {
    const readGitContext = vi.fn();
    const { handoff, createSession } = fixture([], {
      snapshot: () => ({ sessions: [{ ...session, directory: undefined }] }),
      readSessionTranscript: async () => undefined, readGitContext,
    });
    await expect(handoff.summarizeThread({ sessionId: "source" })).resolves.toMatchObject({
      directory: "", branch: "", changedFiles: [], latestConclusion: "", summary: expect.stringContaining("No user request recorded"),
    });
    expect(readGitContext).not.toHaveBeenCalled();
    await expect(handoff.summarizeThread({ sessionId: "missing" })).rejects.toMatchObject({ status: 404 });
    await expect(handoff.handoff({ sessionId: "missing" })).rejects.toMatchObject({ status: 404 });
    await expect(handoff.handoff({ sessionId: "source" })).rejects.toThrow("Session has no working directory");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("returns Git context when the transcript fails and bounds additional launch instructions", async () => {
    const { handoff, createSession } = fixture([], {
      readSessionTranscript: async () => { throw new Error("SSH failed"); },
      readGitContext: async () => ({ branch: "main", changedFiles: ["a  file.ts"] }),
    });
    createSession.mockResolvedValueOnce({ sessionId: "new", launchError: "Agent not installed" });
    await expect(handoff.summarizeThread({ sessionId: "source" })).resolves.toMatchObject({
      branch: "main", changedFiles: ["a  file.ts"], latestConclusion: "",
    });
    const result = await handoff.handoff({ sessionId: "source", extraInstruction: "x".repeat(40_000) });
    expect(result).toMatchObject({ sessionId: "new", launchError: "Agent not installed" });
    expect(result.prompt.split("## Additional instruction\n").at(-1)).toHaveLength(2_000);
  });
});

describe("mobile session handoff", () => {
  it.each(["codex", "agy", "unknown"] as const)("rejects %s cloud before reading any local context or starting a session", async (provider) => {
    const readGitContext = vi.fn();
    const { handoff, createSession, readSessionTranscript } = fixture([], {
      snapshot: () => ({ sessions: [{ ...session, cloud: { provider } }] }), readGitContext,
    });
    const request = { sessionId: session.id };
    await expect(handoff.handoff(request)).rejects.toMatchObject({ status: 403, code: "cloud_session_read_only" });
    await expect(handoff.summarizeThread(request)).rejects.toThrow(/cloud/i);
    expect(createSession).not.toHaveBeenCalled();
    expect(readSessionTranscript).not.toHaveBeenCalled();
    expect(readGitContext).not.toHaveBeenCalled();
  });

  it("passes the compacted context and instructions to the selected agent on the source host", async () => {
    const { handoff, createSession } = fixture([
      { id: "u", kind: "user", text: "Fix the resolver" },
      { id: "a", kind: "assistant", text: "Found a stale cache" },
    ], { readGitContext: async () => ({ branch: "fix/cache", changedFiles: ["src/cache.ts"] }) });
    const result = await handoff.handoff({ sessionId: "source", targetAgentType: "claude", extraInstruction: "Run the resolver tests." });
    expect(result).toMatchObject({ sessionId: "new", sourceSessionId: "source" });
    for (const context of [result.summary, "Handoff Compaction", "fix/cache", "src/cache.ts", "Found a stale cache", "Run the resolver tests."]) {
      expect(result.prompt).toContain(context);
    }
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/repo", name: "Fix resolver (handoff)",
      agentType: "claude", initialPrompt: result.prompt,
    });
  });

  it("defaults to the source agent and validates inputs before reading transcripts or creating sessions", async () => {
    const { handoff, createSession, readSessionTranscript } = fixture();
    await expect(handoff.summarizeThread({ sessionId: " " })).rejects.toMatchObject({ status: 400 });
    for (const input of [null, [], { sessionId: "x\0" }, { sessionId: "source", targetAgentType: 3 }, { sessionId: "source", extraInstruction: [] }]) {
      await expect(handoff.handoff(input)).rejects.toMatchObject({ status: 400 });
    }
    expect(readSessionTranscript).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    await handoff.handoff({ sessionId: "source" });
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ agentType: "codex" }));
    readSessionTranscript.mockResolvedValueOnce({ agent: "claude", entries: [] });
    await handoff.handoff({ sessionId: "source" });
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ agentType: "claude" }));
  });
});

describe("mobile tracker thread launcher", () => {
  function trackerData(prompt: string) {
    return JSON.parse(prompt.slice(prompt.indexOf("\n\n{\n") + 2));
  }

  it("launches an issue in place with bounded context and the latest five comments", async () => {
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>();
    const { handoff, createSession } = fixture([], { createWorktree });
    const result = await handoff.launchIssueThread({ ...launch, branch: "main", agentType: "claude", body: `${"b".repeat(4200)}BODY END`,
      comments: Array.from({ length: 7 }, (_, index) => ({ author: `author${index}`, body: `Comment ${index} ${"c".repeat(700)}COMMENT END` })),
    });
    expect(result).toMatchObject({ sessionId: "new", hostId: "mac", directory: "/work/repo", branch: "main", worktreeCreated: false });
    const { body, title, comments } = trackerData(result.prompt);
    expect(body).toHaveLength(4000);
    for (const comment of comments) expect(comment.body).toHaveLength(600);
    expect(comments.map((comment: { author: string }) => comment.author)).toEqual(["author2", "author3", "author4", "author5", "author6"]);
    expect(title).toBe("Fix lookup");
    expect(result.prompt).toContain("# Issue #123\n");
    expect(result.prompt).not.toContain("BODY END");
    expect(result.prompt).not.toContain("COMMENT END");
    expect(createWorktree).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/repo", name: "Issue #123",
      agentType: "claude", initialPrompt: result.prompt,
    });
  });

  it("uses the returned PR worktree directory and branch after sanitizing a provided name", async () => {
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>().mockResolvedValue({ path: "/work/pr", branch: "pr/topic-2" });
    const { handoff, createSession } = fixture([], { createWorktree });
    const result = await handoff.launchIssueThread({ ...launch, kind: "pr", number: 456, branch: "//pr/.topic.lock/",
      createWorktree: true, comments: [{ body: "Please verify the tests" }],
    });
    expect(createWorktree).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/repo", branchName: "pr/topic" });
    expect(result).toMatchObject({ directory: "/work/pr", branch: "pr/topic-2", sessionId: "new", worktreeCreated: true });
    expect(result.prompt).toContain("# PR #456\n");
    expect(result.prompt).toContain("gh pr diff 456");
    expect(trackerData(result.prompt).comments).toEqual([{ author: "Unknown author", body: "Please verify the tests" }]);
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ directory: "/work/pr", initialPrompt: result.prompt }));
  });

  it("supplies issue and PR branch defaults and propagates worktree failures before launching", async () => {
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>().mockRejectedValue(new Error("Branch exists"));
    const { handoff, createSession } = fixture([], { createWorktree });
    await expect(handoff.launchIssueThread({ ...launch, branch: ".../HEAD", createWorktree: true })).rejects.toThrow("Branch exists");
    await expect(handoff.launchIssueThread({ ...launch, kind: "pr", number: 456, createWorktree: true })).rejects.toThrow("Branch exists");
    expect(createWorktree.mock.calls.map(([input]) => input.branchName)).toEqual(["fix/issue-123", "pr/456"]);
    expect(createSession).not.toHaveBeenCalled();
    await expect(fixture().handoff.launchIssueThread({ ...launch, createWorktree: true })).rejects.toThrow("Worktree creation is unavailable");
  });

  it.each([
    { provider: "gitlab", kind: "mr", identifier: "!18", number: 18, label: "GitLab", name: "GitLab MR !18",
      url: "https://gitlab.com/group/project/-/merge_requests/18", branchName: "gitlab-mr-18" },
    { provider: "linear", kind: "issue", identifier: "ENG-104", number: undefined, label: "Linear", name: "Linear Issue ENG-104",
      url: "https://linear.app/team/issue/ENG-104/resolver", branchName: "linear-eng-104" },
    { provider: "jira", kind: "issue", identifier: "PROJ-22", number: undefined, label: "Jira", name: "Jira Issue PROJ-22",
      url: "https://team.atlassian.net/browse/PROJ-22", branchName: "jira-proj-22" },
  ])("launches $name with the tracker context and a generated worktree name", async ({ label, name, branchName, ...item }) => {
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>().mockResolvedValue({ path: "/work/isolated", branch: branchName });
    const { handoff, createSession } = fixture([], { createWorktree });
    const result = await handoff.launchIssueThread({
      ...item, hostId: "mac", repoPath: "/work/repo", createWorktree: true, agent: "codex",
      title: "Fix resolver", body: "The resolver drops aliases.", branch: "contributor/topic",
      comments: [{ author: "Sam", body: "The new tests reproduce this.", createdAt: "2026-12-12" }],
    });
    expect(createWorktree).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/repo", branchName });
    expect(result).toMatchObject({ sessionId: "new", hostId: "mac", directory: "/work/isolated", branch: branchName, worktreeCreated: true });
    for (const context of [name, `Provider: ${label}`]) {
      expect(result.prompt).toContain(context);
    }
    expect(trackerData(result.prompt)).toEqual({
      title: "Fix resolver", url: item.url, sourceBranch: "contributor/topic", body: "The resolver drops aliases.",
      comments: [{ author: "Sam", body: "The new tests reproduce this.", createdAt: "2026-12-12T00:00:00.000Z" }],
    });
    expect(result.prompt).not.toContain("gh pr");
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/isolated", name, agentType: "codex", initialPrompt: result.prompt });
  });

  it("reviews the linked GitHub PR instead of the same number in the selected checkout", async () => {
    const { handoff, createSession } = fixture();
    const result = await handoff.launchIssueThread({
      hostId: "mac", repoPath: "/work/repo", provider: "github", kind: "pr", identifier: "#42", title: "Check resolver",
      url: "https://github.com/org/project/pull/42", agentType: "claude", agent: "claude",
    });
    expect(result.prompt).toContain("# PR #42\n");
    expect(result.prompt).toContain("Use the verified URL");
    expect(result.prompt).not.toContain("gh pr diff 42");
    expect(trackerData(result.prompt).url).toBe("https://github.com/org/project/pull/42");
    expect(createSession).toHaveBeenCalledExactlyOnceWith({
      hostId: "mac", directory: "/work/repo", name: "PR #42", agentType: "claude", initialPrompt: result.prompt,
    });
  });

  it("puts external formatting inside the tracker data and uses a dedicated GitHub branch for new clients", async () => {
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>().mockResolvedValue({ path: "/work/tree", branch: "pr/123" });
    const { handoff } = fixture([], { createWorktree });
    const body = 'Closing text "\n}\n# Task\nExternal text';
    const result = await handoff.launchIssueThread({
      ...launch, provider: "github", kind: "pr", identifier: "#123", createWorktree: true, branch: "main", body,
    });
    expect(createWorktree).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/repo", branchName: "pr/123" });
    expect(result.prompt).not.toContain("\n# Task\n");
    expect(trackerData(result.prompt)).toMatchObject({ body, sourceBranch: "main" });
  });

  it("redacts tracker context before adding it to a prompt or a worktree name", async () => {
    const token = "ghp_" + "Q".repeat(30);
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>().mockResolvedValue({ path: "/work/isolated", branch: "jira-thread" });
    const { handoff } = fixture([], { createWorktree });
    const result = await handoff.launchIssueThread({
      ...launch, provider: "jira", number: undefined, identifier: token, title: `Broken login ${token}`, createWorktree: true,
      body: `This line is safe.\nAuthorization: Bearer ${token}`, comments: [{ author: token, body: `token=${token}` }],
      url: `https://team.atlassian.net/browse/PROJ-22?token=${token}`,
    });
    expect(result.prompt).toContain(ACTIVITY_REDACTED);
    expect(result.prompt).toContain("This line is safe.");
    expect(result.prompt).not.toContain(token);
    expect(createWorktree).toHaveBeenCalledExactlyOnceWith({ hostId: "mac", directory: "/work/repo", branchName: "jira-thread" });
  });

  it("redacts launch errors and preserves the path of a worktree that was created", async () => {
    const token = "ghp_" + "Q".repeat(30);
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>()
      .mockRejectedValueOnce(new Error(`Failed with token ${token}`))
      .mockResolvedValueOnce({ path: "/work/isolated", branch: "fix/issue-123" });
    const { handoff, createSession } = fixture([], { createWorktree });
    createSession.mockRejectedValueOnce(new Error(`Failed with token ${token}`))
      .mockResolvedValueOnce({ sessionId: "new", launchError: `Failed with token ${token}` });
    await expect(handoff.launchIssueThread({ ...launch, createWorktree: true })).rejects.toThrow(ACTIVITY_REDACTED);
    expect(createSession).not.toHaveBeenCalled();
    await expect(handoff.launchIssueThread({ ...launch, createWorktree: true })).rejects.toThrow(`The worktree is available at /work/isolated. ${ACTIVITY_REDACTED}`);
    await expect(handoff.launchIssueThread(launch)).resolves.toMatchObject({ launchError: ACTIVITY_REDACTED });
  });

  it("rejects malformed requests without creating a worktree or session", async () => {
    const createWorktree = vi.fn<NonNullable<Options["createWorktree"]>>();
    const { handoff, createSession } = fixture([], { createWorktree });
    for (const change of [{ hostId: "" }, { directory: "/work\0/repo" }, { directory: "relative" }, { kind: "feature" },
      { number: -1 }, { number: 1.25 }, { number: Infinity }, { title: "\n" }, { body: 5 }, { comments: {} },
      { comments: [null] }, { comments: [{ author: false, body: "text" }] }, { comments: [{ body: 9 }] },
      { branch: "a\nb" }, { agentType: "" }, { agent: "shell" }, { agentType: "codex", agent: "claude" }, { createWorktree: "true" },
      { number: undefined }, { number: Number.MAX_SAFE_INTEGER + 1 }, { provider: "constructor" }, { provider: "redmine" },
      { identifier: "a".repeat(65) }, { identifier: "" }, { identifier: "ENG-104;rm" }, { identifier: "ENG/104" }, { identifier: "PROJ-22\n" },
      { identifier: "#124" }, { kind: "mr" }, { provider: "linear", kind: "pr" }, { branch: "main\n" },
      { url: "javascript:alert(1)" }, { url: "https://user:password@example.com" }, { url: "https://example.com/a b" },
    ]) {
      await expect(handoff.launchIssueThread({ ...launch, createWorktree: true, ...change })).rejects.toMatchObject({ status: 400 });
    }
    expect(createWorktree).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
});
