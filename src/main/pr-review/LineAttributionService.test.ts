import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acpFileEdits } from "../structured-chat/turn-activity";
import {
  LineAttributionService,
  attributeExternalFsChanges,
  parseUnifiedDiffHunks,
} from "./index";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moshi-line-attr-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LineAttributionService", () => {
  it("parses -U3 contextual hunks without marking unchanged context lines", () => {
    const patch = [
      "@@ -10,5 +10,6 @@",
      " context10",
      "-old11",
      "+new11",
      "+new12",
      " context12",
      " context13",
      " context14",
    ].join("\n");

    const hunks = parseUnifiedDiffHunks(patch);
    expect(hunks).toEqual([{ oldStart: 11, oldCount: 1, newStart: 11, newCount: 2 }]);

    const pureInsertU3 = [
      "@@ -1,3 +1,4 @@",
      " line1",
      "+inserted",
      " line2",
      " line3",
    ].join("\n");
    expect(parseUnifiedDiffHunks(pureInsertU3)).toEqual([
      { oldStart: 1, oldCount: 0, newStart: 2, newCount: 1 },
    ]);
  });

  it("attributes AI patches, shifts existing ranges on insertions/deletions, and handles renames", async () => {
    const dir = makeTempDir();
    const events: unknown[] = [];
    const svc = new LineAttributionService({
      dataDirectory: dir,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      onChange: (ev) => events.push(ev),
    });

    // AI creates a 10-line file
    await svc.recordAiPatch(
      "host-1",
      "/repo",
      [
        {
          path: "src/app.ts",
          patch: "@@ -0,0 +1,10 @@\n" + Array.from({ length: 10 }, (_, i) => `+line ${i + 1}`).join("\n"),
          added: 10,
          removed: 0,
        },
      ],
      { agent: "claude", sessionId: "chat-1" },
    );

    let file = svc.getFileAttribution("host-1", "/repo", "src/app.ts");
    expect(file.aiLines).toBe(10);
    expect(file.humanLines).toBe(0);
    expect(file.aiRatio).toBe(1);
    expect(file.ranges).toEqual([
      {
        startLine: 1,
        endLine: 10,
        origin: "ai",
        agent: "claude",
        sessionId: "chat-1",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    // Human edits lines 4..6 -> splits AI range into [1..3], human [4..6], AI [7..10]
    file = await svc.recordHumanEdit("host-1", "/repo", "src/app.ts", [{ startLine: 4, endLine: 6 }]);
    expect(file.aiLines).toBe(7);
    expect(file.humanLines).toBe(3);
    expect(file.aiRatio).toBeCloseTo(0.7, 5);
    expect(file.ranges.map((r) => [r.startLine, r.endLine, r.origin])).toEqual([
      [1, 3, "ai"],
      [4, 6, "human"],
      [7, 10, "ai"],
    ]);

    // AI inserts 2 lines after line 2 -> shifts [3..3] to [5..5], human [4..6] to [6..8], AI [7..10] to [9..12]
    await svc.recordAiPatch(
      "host-1",
      "/repo",
      [
        {
          path: "src/app.ts",
          patch: "@@ -2,0 +3,2 @@\n+inserted1\n+inserted2",
          added: 2,
          removed: 0,
        },
      ],
      { agent: "claude", sessionId: "chat-1" },
    );

    file = svc.getFileAttribution("host-1", "/repo", "src/app.ts");
    expect(file.ranges.map((r) => [r.startLine, r.endLine, r.origin])).toEqual([
      [1, 5, "ai"],
      [6, 8, "human"],
      [9, 12, "ai"],
    ]);

    // Rename file with a small edit
    await svc.recordAiPatch(
      "host-1",
      "/repo",
      [
        {
          path: "src/main.ts",
          previousPath: "src/app.ts",
          patch: "@@ -1,1 +1,1 @@\n-old\n+new",
          added: 1,
          removed: 1,
        },
      ],
      { agent: "codex", sessionId: "chat-2" },
    );

    expect(svc.getFileAttribution("host-1", "/repo", "src/app.ts").ranges).toEqual([]);
    const renamed = svc.getFileAttribution("host-1", "/repo", "src/main.ts");
    expect(renamed.aiLines).toBe(9);
    expect(renamed.humanLines).toBe(3);
    expect(events.length).toBeGreaterThanOrEqual(4);

    // Persistence across reload
    await svc.flush();
    const reloaded = new LineAttributionService({ dataDirectory: dir });
    const snap = reloaded.getRepoSnapshot("host-1", "/repo");
    expect(snap.aiLines).toBe(9);
    expect(snap.humanLines).toBe(3);
    expect(snap.files["src/main.ts"]?.ranges.length).toBe(4);

    // Clear file
    const cleared = await reloaded.clearFile("host-1", "/repo", "src/main.ts");
    expect(cleared.ranges).toEqual([]);
    expect(reloaded.getRepoSnapshot("host-1", "/repo").aiLines).toBe(0);
  });

  it("applies Node edits on top of attribution published by an external writer", async () => {
    const dir = makeTempDir();
    const svc = new LineAttributionService({ dataDirectory: dir });
    await svc.recordHumanEdit("host", "/repo", "local.ts", [{ startLine: 1, endLine: 1 }]);

    const path = join(dir, "pr-review-attribution.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    const repo = Object.values(file.repos)[0] as { files: Record<string, unknown> };
    repo.files["external.ts"] = [{ startLine: 2, endLine: 4, origin: "ai", updatedAt: "2026-01-01T00:00:00Z" }];
    writeFileSync(`${path}.external`, JSON.stringify(file));
    renameSync(`${path}.external`, path);

    await Promise.all([
      svc.recordHumanEdit("host", "/repo", "second.ts", [{ startLine: 1, endLine: 2 }]),
      svc.recordHumanEdit("host", "/repo", "third.ts", [{ startLine: 1, endLine: 3 }]),
    ]);
    const { files } = new LineAttributionService({ dataDirectory: dir }).getRepoSnapshot("host", "/repo");
    expect(files["external.ts"]?.aiLines).toBe(3);
    expect(files["local.ts"]?.humanLines).toBe(1);
    expect(files["second.ts"]?.humanLines).toBe(2);
    expect(files["third.ts"]?.humanLines).toBe(3);
  });

  it("delegates writes and propagates Core errors without a local write", async () => {
    const dir = makeTempDir();
    const rustCoreForwarder = vi.fn().mockRejectedValue(new Error("Core unavailable"));
    const svc = new LineAttributionService({ dataDirectory: dir, rustCoreForwarder });
    const editedRanges = [{ startLine: 1, endLine: 1 }];
    await expect(svc.recordHumanEdit("host", "/repo", "a.ts", editedRanges)).rejects.toThrow("Core unavailable");
    expect(rustCoreForwarder).toHaveBeenCalledWith("pr-review:attribution-record-human", {
      hostId: "host", repositoryPath: "/repo", relativePath: "a.ts", editedRanges,
    });
    expect(() => readFileSync(join(dir, "pr-review-attribution.json"))).toThrow(/ENOENT/u);
  });

  it("handles human edits with positive and negative lineDelta", async () => {
    const dir = makeTempDir();
    const svc = new LineAttributionService({ dataDirectory: dir });
    await svc.recordAiPatch(
      "host-1",
      "/repo",
      [{ path: "a.ts", patch: "@@ -0,0 +1,10 @@\n" + "+x\n".repeat(10), added: 10, removed: 0 }],
      { agent: "claude" },
    );

    // Human replaces line 5 with 3 lines (lineDelta = +2): lines 5..7 become human, old 6..10 shift to 8..12
    const afterInsert = await svc.recordHumanEdit("host-1", "/repo", "a.ts", [
      { startLine: 5, endLine: 7, lineDelta: 2 },
    ]);
    expect(afterInsert.ranges.map((r) => [r.startLine, r.endLine, r.origin])).toEqual([
      [1, 4, "ai"],
      [5, 7, "human"],
      [8, 12, "ai"],
    ]);
  });

  it("extracts TurnFileEdit from ACP edit/write tool completions", () => {
    const patchEdits = acpFileEdits(
      "/repo",
      "edit_file",
      { file_path: "/repo/src/foo.ts", old_string: "a", new_string: "b\nc", start_line: 3 },
      { ok: true },
    );
    expect(patchEdits).toHaveLength(1);
    expect(patchEdits[0]?.path).toBe("src/foo.ts");
    expect(patchEdits[0]?.patch).toContain("@@ -3,1 +3,2 @@");

    const writeEdits = acpFileEdits(
      "/repo",
      "write_file",
      { path: "src/new.ts", content: "one\ntwo\n" },
      "ok",
    );
    expect(writeEdits).toHaveLength(1);
    expect(writeEdits[0]?.path).toBe("src/new.ts");
    expect(writeEdits[0]?.added).toBe(2);
  });

  it("attributes external fs changes when a terminal agent in the repo is actively working", async () => {
    const dir = makeTempDir();
    const svc = new LineAttributionService({ dataDirectory: dir });
    const runner = {
      run: vi.fn(async () => ({
        exitCode: 0,
        stdout: "@@ -2,0 +3,2 @@\n+const a = 1;\n+const b = 2;\n",
        stderr: "",
      })),
    };

    await attributeExternalFsChanges({
      event: { hostId: "h1", rootPath: "/repo", changedPaths: ["/repo/src/x.ts"] },
      getSnapshot: () => ({
        language: "en",
        tasks: [],
        stages: [],
        hosts: [
          {
            host: {
              id: "h1",
              displayName: "Local",
              address: "127.0.0.1",
              sshPort: 22,
              username: "dev",
              authKind: "ssh-agent",
              preferredTransport: "ssh",
              createdAt: "",
              updatedAt: "",
            },
            runtimeState: "online",
            sessions: [
              {
                id: "s1",
                provider: "moshi",
                hostId: "h1",
                remoteSessionId: "s1",
                agentType: "codex",
                cwd: "/repo",
                runtimeState: "working",
                hookState: { paneId: "p1", state: "working", seq: 1 },
              },
            ],
          },
        ],
      }),
      runner,
      attribution: svc,
    });

    await svc.flush();
    const attr = svc.getFileAttribution("h1", "/repo", "src/x.ts");
    expect(attr.aiLines).toBe(2);
    expect(attr.ranges[0]?.agent).toBe("codex");
  });
});

it("applies Antigravity multi-hunk edits in original and shifted line coordinates", async () => {
  const svc = new LineAttributionService({ dataDirectory: makeTempDir() });
  const edits = acpFileEdits("/repo", "edit", {
    Path: "/repo/file.txt",
    Edits: [
      { StartLine: 2, Target: "a", Replacement: "first\nsecond" },
      { StartLine: 8, Target: "old", Replacement: "last" },
    ],
  }, {});
  await svc.recordAiPatch("mac", "/repo", edits, { agent: "antigravity", sessionId: "chat" });
  expect(svc.getFileAttribution("mac", "/repo", "file.txt").ranges).toMatchObject([
    { startLine: 2, endLine: 3 }, { startLine: 9, endLine: 9 },
  ]);
});
