import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import { RemoteCommandError, type RemoteCommandRunner } from "../remote";
import { loadWorkspaceConfig, parseWorkspaceYaml } from "./WorkspaceConfig";

const sampleHost: HostRecord = {
  id: "host-1",
  displayName: "Build Box",
  address: "10.0.0.5",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("parseWorkspaceYaml", () => {
  it("parses full workspace.yaml with comments, scalars, arrays, and crossReview", () => {
    const yaml = `
# Project autopilot configuration
isolation: worktree # worktree | direct_lock
baseBranch: main
symlinks:
  - node_modules # shared deps
  - .venv
copyIgnored:
  - .env
  - .env.local
setupCommands:
  - npm run prepare
verifyCommands:
  - npm run typecheck
  - npm test
previewUrl: http://127.0.0.1:5173
crossReview:
  enabled: true
  reviewerBackend: claude
  spec: "Focus on P0 and P1 bugs"
`;

    expect(parseWorkspaceYaml(yaml)).toEqual({
      isolation: "worktree",
      baseBranch: "main",
      symlinks: ["node_modules", ".venv"],
      copyIgnored: [".env", ".env.local"],
      setupCommands: ["npm run prepare"],
      verifyCommands: ["npm run typecheck", "npm test"],
      previewUrl: "http://127.0.0.1:5173",
      crossReview: {
        enabled: true,
        reviewerBackend: "claude",
        spec: "Focus on P0 and P1 bugs",
      },
    });
  });

  it("handles inline flow arrays, quoted strings with #, escapes, and CRLF/BOM", () => {
    const yaml = [
      "\uFEFF---",
      "isolation: direct_lock",
      'symlinks: [node_modules, "packages/ui/node_modules", \'.cache\']',
      "copyIgnored: []",
      "verifyCommands:",
      '  - "npm test -- --grep \\"issue #42\\"" # trailing comment',
      "  - 'echo ''hello #world'''",
      "crossReview:",
      "  enabled: false",
      "  reviewerBackend: codex",
      "  spec: |-",
      "    Line 1: check P0",
      "    Line 2: check P1",
      "...",
    ].join("\r\n");

    expect(parseWorkspaceYaml(yaml)).toEqual({
      isolation: "direct_lock",
      symlinks: ["node_modules", "packages/ui/node_modules", ".cache"],
      copyIgnored: [],
      verifyCommands: ['npm test -- --grep "issue #42"', "echo 'hello #world'"],
      crossReview: {
        enabled: false,
        reviewerBackend: "codex",
        spec: "Line 1: check P0\nLine 2: check P1",
      },
    });
  });

  it("ignores invalid isolation modes, invalid backend IDs, and unknown keys cleanly", () => {
    const yaml = `
isolation: invalid_mode
unknownKey: foo
unknownBlock:
  nested: true
baseBranch: develop
crossReview:
  enabled: maybe
  reviewerBackend: "INVALID BACKEND!"
`;

    expect(parseWorkspaceYaml(yaml)).toEqual({
      baseBranch: "develop",
      crossReview: {},
    });
  });

  it("returns empty object for blank or comment-only content", () => {
    expect(parseWorkspaceYaml("")).toEqual({});
    expect(parseWorkspaceYaml("# just a comment\n   \n")).toEqual({});
  });
});

describe("loadWorkspaceConfig", () => {
  it("loads local .moshi/workspace.yaml and returns undefined when absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-ws-cfg-"));
    try {
      expect(await loadWorkspaceConfig({ kind: "local" }, dir)).toBeUndefined();

      await mkdir(join(dir, ".moshi"), { recursive: true });
      await writeFile(
        join(dir, ".moshi", "workspace.yaml"),
        "isolation: worktree\nbaseBranch: main\nverifyCommands:\n  - npm test\n",
        "utf8",
      );

      expect(await loadWorkspaceConfig({ kind: "local" }, dir)).toEqual({
        isolation: "worktree",
        baseBranch: "main",
        verifyCommands: ["npm test"],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loads remote .moshi/workspace.yaml via SSH cat and handles missing files/hosts", async () => {
    const run = vi.fn<RemoteCommandRunner["run"]>().mockResolvedValueOnce({
      stdout: "isolation: direct_lock\npreviewUrl: http://localhost:3000\n",
      stderr: "",
      exitCode: 0,
    });
    const ssh: RemoteCommandRunner = { run };

    const cfg = await loadWorkspaceConfig({ kind: "ssh", hostId: "host-1" }, "/srv/project/", {
      resolveHost: (id) => (id === "host-1" ? sampleHost : undefined),
      ssh,
    });

    expect(cfg).toEqual({
      isolation: "direct_lock",
      previewUrl: "http://localhost:3000",
    });
    expect(run).toHaveBeenCalledWith(
      sampleHost,
      ["cat", "/srv/project/.moshi/workspace.yaml"],
      expect.objectContaining({ timeoutMs: 15_000 }),
    );

    // Missing file on remote (RemoteCommandError) -> undefined
    run.mockRejectedValueOnce(new RemoteCommandError("No such file", 1));
    expect(
      await loadWorkspaceConfig({ kind: "ssh", hostId: "host-1" }, "/srv/project", {
        resolveHost: () => sampleHost,
        ssh,
      }),
    ).toBeUndefined();

    // Missing host -> undefined without invoking ssh
    expect(
      await loadWorkspaceConfig({ kind: "ssh", hostId: "unknown" }, "/srv/project", {
        resolveHost: () => undefined,
        ssh,
      }),
    ).toBeUndefined();
  });
});
