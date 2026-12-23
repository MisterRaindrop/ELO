import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { LineAttributionService, ReviewGuideService, extractJsonObject, parseReviewGuideJson } from "./index";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moshi-review-guide-"));
  tempDirs.push(dir);
  return dir;
}

const fakeHost: HostRecord = {
  id: "host-1",
  displayName: "Local",
  address: "127.0.0.1",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "",
  updatedAt: "",
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ReviewGuideService", () => {
  it("strips markdown fences and sorts walkthrough stops by risk with AI ratios", () => {
    const raw = [
      "Here is the review guide:",
      "```json",
      JSON.stringify({
        overview: "Adds token validation and cache eviction.",
        riskSummary: "Auth check bypass risk if secret header is missing.",
        walkthroughOrder: [
          { title: "Docs update", risk: "low", focusReason: "Minor copy change", filePath: "README.md", startLine: 1, endLine: 5 },
          { title: "Auth middleware", risk: "high", focusReason: "Security boundary", filePath: "src/auth.ts", startLine: 12, endLine: 40 },
          { title: "Cache TTL", risk: "medium", focusReason: "Eviction boundary", filePath: "src/cache.ts", startLine: 20, endLine: 30 },
        ],
        checklist: [
          { label: "Verify invalid tokens return 401", filePath: "src/auth.ts", line: 18 },
          "Run unit tests",
        ],
      }),
      "```",
    ].join("\n");

    expect(extractJsonObject(raw)).toBeTypeOf("object");
    const guide = parseReviewGuideJson(raw, {
      hostId: "host-1",
      repositoryPath: "/repo",
      baseRef: "main",
      headSha: "abc123",
      diffHash: "hash1",
      truncated: false,
      agentLabel: "Claude Code",
      generatedAt: "2026-01-01T00:00:00.000Z",
      aiRatioForFile: (p) => (p === "src/auth.ts" ? 0.85 : undefined),
    });

    expect(guide.walkthroughOrder.map((g) => g.risk)).toEqual(["high", "medium", "low"]);
    expect(guide.walkthroughOrder[0]?.aiRatio).toBe(0.85);
    expect(guide.walkthroughOrder[0]?.filePath).toBe("src/auth.ts");
    expect(guide.checklist).toHaveLength(2);
    expect(guide.checklist[0]?.filePath).toBe("src/auth.ts");
  });

  it("throws a clear error on invalid JSON or missing overview", () => {
    expect(() =>
      parseReviewGuideJson("not json at all", {
        hostId: "h",
        repositoryPath: "/r",
        diffHash: "x",
        truncated: false,
        agentLabel: "Claude",
        generatedAt: "",
        aiRatioForFile: () => undefined,
      }),
    ).toThrow(/JSON/u);

    expect(() =>
      parseReviewGuideJson("{}", {
        hostId: "h",
        repositoryPath: "/r",
        diffHash: "x",
        truncated: false,
        agentLabel: "Claude",
        generatedAt: "",
        aiRatioForFile: () => undefined,
      }),
    ).toThrow(/overview/u);
  });

  it("generates, enriches with AI attribution, caches atomically, and supports forceRefresh", async () => {
    const dir = makeTempDir();
    const attribution = new LineAttributionService({ dataDirectory: dir });
    await attribution.recordAiPatch(
      "host-1",
      "/repo",
      [{ path: "src/auth.ts", patch: "@@ -0,0 +1,20 @@\n" + "+line\n".repeat(20), added: 20, removed: 0 }],
      { agent: "claude" },
    );

    const runPrompt = vi.fn(async (_host: HostRecord, _repo: string, _action: string, _prompt: string) => ({
      stdout: JSON.stringify({
        overview: "Hardened auth checks.",
        riskSummary: "Check fallback behavior.",
        walkthroughOrder: [
          { title: "Auth check", risk: "high", focusReason: "AI authored security code", filePath: "src/auth.ts", startLine: 1, endLine: 20 },
        ],
        checklist: [{ label: "Check 401 path", filePath: "src/auth.ts", line: 10 }],
      }),
      agentLabel: "Claude Code",
      diffBudget: 40_000,
    }));

    const svc = new ReviewGuideService({
      dataDirectory: dir,
      host: async () => fakeHost,
      gitWrite: {
        branchState: async () => ({
          branch: "feat/auth",
          detached: false,
          unborn: false,
          ahead: 1,
          behind: 0,
          remotes: ["origin"],
          baseCandidates: ["main"],
          defaultBase: "main",
        }),
        pullRequestContext: async () => ({
          branch: "feat/auth",
          base: "main",
          currentTitle: "",
          currentBody: "",
          currentDraft: false,
          commitSummary: "- harden auth",
          changeSummary: "M\tsrc/auth.ts",
          patch: "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,1 +1,2 @@\n+check()\n",
        }),
      },
      runner: {
        run: async () => ({ exitCode: 0, stdout: "deadbeef1234567890\n", stderr: "" }),
      },
      drafts: { runPrompt },
      attribution,
    });

    const first = await svc.generate({ hostId: "host-1", repositoryPath: "/repo" });
    expect(first.cached).toBeUndefined();
    expect(first.walkthroughOrder[0]?.aiRatio).toBe(1);
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(runPrompt.mock.calls[0]?.[3]).toContain("100% AI");

    // Second call hits cache
    const second = await svc.generate({ hostId: "host-1", repositoryPath: "/repo" });
    expect(second.cached).toBe(true);
    expect(runPrompt).toHaveBeenCalledTimes(1);

    // Reload from disk preserves cache
    await svc.flush();
    const reloaded = new ReviewGuideService({
      dataDirectory: dir,
      host: async () => fakeHost,
      gitWrite: {
        branchState: async () => ({
          branch: "feat/auth",
          detached: false,
          unborn: false,
          ahead: 1,
          behind: 0,
          remotes: ["origin"],
          baseCandidates: ["main"],
          defaultBase: "main",
        }),
        pullRequestContext: async () => ({
          branch: "feat/auth",
          base: "main",
          currentTitle: "",
          currentBody: "",
          currentDraft: false,
          commitSummary: "- harden auth",
          changeSummary: "M\tsrc/auth.ts",
          patch: "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1,1 +1,2 @@\n+check()\n",
        }),
      },
      runner: {
        run: async () => ({ exitCode: 0, stdout: "deadbeef1234567890\n", stderr: "" }),
      },
      drafts: { runPrompt },
      attribution,
    });
    expect(reloaded.getLatest("host-1", "/repo")?.overview).toBe("Hardened auth checks.");

    const path = join(dir, "pr-review-guides.json");
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    const external = { ...first, repositoryPath: "/external", overview: "External guide" };
    const externalKey = JSON.stringify([external.hostId, external.repositoryPath, external.baseRef, external.headSha, external.diffHash]);
    persisted.guides[externalKey] = external;
    writeFileSync(`${path}.external`, JSON.stringify(persisted));
    renameSync(`${path}.external`, path);

    // forceRefresh re-invokes the agent
    const refreshed = await reloaded.generate({ hostId: "host-1", repositoryPath: "/repo", forceRefresh: true });
    expect(refreshed.cached).toBeUndefined();
    expect(runPrompt).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(path, "utf8")).guides[externalKey]).toEqual(external);
  });

  it("falls back to working-tree diff when branch-vs-base diff is empty", async () => {
    const dir = makeTempDir();
    const attribution = new LineAttributionService({ dataDirectory: dir });
    const runPrompt = vi.fn(async (_host: HostRecord, _repo: string, _action: string, _prompt: string) => ({
      stdout: JSON.stringify({
        overview: "Working tree edit.",
        riskSummary: "Low risk.",
        walkthroughOrder: [],
        checklist: [],
      }),
      agentLabel: "Codex",
      diffBudget: 40_000,
    }));

    const svc = new ReviewGuideService({
      dataDirectory: dir,
      host: async () => fakeHost,
      gitWrite: {
        branchState: async () => ({
          branch: "main",
          detached: false,
          unborn: false,
          ahead: 0,
          behind: 0,
          remotes: ["origin"],
          baseCandidates: ["main"],
          defaultBase: "main",
        }),
        pullRequestContext: async () => null,
      },
      runner: {
        run: async (_host, argv) => {
          if (argv.includes("rev-parse")) return { exitCode: 0, stdout: "111111\n", stderr: "" };
          if (argv.includes("--name-status")) return { exitCode: 0, stdout: "M\tsrc/ui.tsx\n", stderr: "" };
          return { exitCode: 0, stdout: "@@ -1,1 +1,2 @@\n+const x = 1;\n", stderr: "" };
        },
      },
      drafts: { runPrompt },
      attribution,
    });

    const guide = await svc.generate({ hostId: "host-1", repositoryPath: "/repo" });
    expect(guide.overview).toBe("Working tree edit.");
    expect(runPrompt).toHaveBeenCalledTimes(1);
  });
});
