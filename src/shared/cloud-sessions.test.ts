import { describe, expect, it } from "vitest";
import {
  AGY_CLOUD_WEB_URL,
  CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES,
  CODEX_CLOUD_WEB_URL,
  cloudRefFromTarget,
  estimateBase64Bytes,
  isValidCloudEnvId,
  isValidCloudProject,
  isValidCloudProjectId,
  normalizeGitHubRepo,
  parseCloudExecutionTarget,
  parseCloudSessionRef,
  sessionCapabilities,
} from "./cloud-sessions";

const invalidNames = ["-flag", "--help", "a\0b", "a\nb", "a\rb", "a\tb", "a\u007fb", "a".repeat(161)];
const projectMeta = { projectId: "cp_owner-repo_1234abcd", projectName: "项目 A", repo: "Owner/Repo" };

describe("normalizeGitHubRepo", () => {
  it.each([
    "Owner/Repo",
    "Owner/Repo.git",
    "  github.com/Owner/Repo/  ",
    "https://github.com/Owner/Repo",
    "https://github.com/Owner/Repo.git",
    "https://www.GitHub.com/Owner/Repo.git/",
    "git@github.com:Owner/Repo.git",
    "ssh://git@github.com/Owner/Repo",
    "ssh://git@github.com/Owner/Repo.git",
  ])("preserves the case of the owner and repository in %s", (repo) => {
    expect(normalizeGitHubRepo(repo)).toBe("Owner/Repo");
  });

  it("allows dots, underscores and hyphens and limits each component to 100 characters", () => {
    const limit = "a".repeat(100);
    expect(normalizeGitHubRepo("my-org/a_b.c")).toBe("my-org/a_b.c");
    expect(normalizeGitHubRepo(limit + "/" + limit)).toBe(limit + "/" + limit);
    expect(normalizeGitHubRepo(limit + "x/repo")).toBeUndefined();
    expect(normalizeGitHubRepo("owner/" + limit + "x")).toBeUndefined();
  });

  it("rejects malformed paths, dot segments and control characters before trimming", () => {
    for (const repo of [
      undefined, null, 1, {}, [], "", "  ", "owner", "/repo", "owner/", "owner/two/parts", "a/b c",
      "./repo", "../repo", "owner/.", "owner/..", "owner/../repo", "https://github.com/owner/..",
      "git@github.com:../repo.git", "\towner/repo", "owner/repo\n", "owner/re\0po", "owner/repo\u007f",
      "https://github.com/own\rer/repo",
    ]) {
      expect(normalizeGitHubRepo(repo)).toBeUndefined();
    }
  });

  it("rejects foreign hosts, unsupported URLs and credentials", () => {
    for (const repo of [
      "https://gitlab.com/owner/repo", "https://github.com.example.org/owner/repo",
      "https://github.com/owner/repo/issues", "ftp://github.com/owner/repo",
      "https://user@github.com/owner/repo", "https://user:pass@github.com/owner/repo.git",
      "git@example.org:owner/repo.git", "ssh://user@github.com/owner/repo.git",
    ]) {
      expect(normalizeGitHubRepo(repo)).toBeUndefined();
    }
  });
});

describe("cloud target identifiers", () => {
  it("accepts bounded ASCII environment IDs with an alphanumeric first character", () => {
    for (const id of ["0", "asenvcfg_Ab.1:2-3", "x".repeat(160)]) expect(isValidCloudEnvId(id)).toBe(true);
    for (const id of ["_env", ".env", ":env", "a b", "a/b", "项目"]) expect(isValidCloudEnvId(id)).toBe(false);
  });

  it("allows Unicode letters and internal spaces in AGY project names", () => {
    for (const project of ["0", "_build", "测试 项目-1", "é".repeat(160)]) expect(isValidCloudProject(project)).toBe(true);
    for (const project of [".project", " Project", "Project "]) expect(isValidCloudProject(project)).toBe(false);
  });

  it("validates unified project IDs independently of provider names and their longer limits", () => {
    for (const id of ["0", projectMeta.projectId, "A.b_c:d-1", "x".repeat(128)]) {
      expect(isValidCloudProjectId(id)).toBe(true);
    }
    for (const id of ["_id", ".id", ":id", "a b", "a/b", "项目", " id", "id ", "x".repeat(129)]) {
      expect(isValidCloudProjectId(id)).toBe(false);
    }
  });

  it("rejects invalid types, empty names, flags, control characters and oversized values", () => {
    for (const value of [undefined, null, false, 1, {}, [], "", " ", ...invalidNames]) {
      expect(isValidCloudEnvId(value)).toBe(false);
      expect(isValidCloudProject(value)).toBe(false);
      expect(isValidCloudProjectId(value)).toBe(false);
    }
  });
});

describe("parseCloudExecutionTarget", () => {
  it("keeps the trimmed project ID with either provider's launch fields, excluding persisted metadata", () => {
    const input = { ...projectMeta, projectId: " cp_42 " };
    expect(parseCloudExecutionTarget({ ...input, provider: "codex", envId: " asenvcfg_1 " }))
      .toStrictEqual({ provider: "codex", projectId: "cp_42", envId: "asenvcfg_1" });
    expect(parseCloudExecutionTarget({ ...input, provider: "agy", project: " remote A " }))
      .toStrictEqual({ provider: "agy", projectId: "cp_42", project: "remote A" });
  });

  it.each(["codex", "agy"])("allows a project ID alone but rejects malformed IDs for %s", (provider) => {
    const target = { provider, projectId: projectMeta.projectId };
    expect(parseCloudExecutionTarget(target)).toStrictEqual(target);
    for (const projectId of [undefined, null, "", "  "]) {
      expect(parseCloudExecutionTarget({ provider, projectId })).toStrictEqual({ provider });
    }
    for (const projectId of [1, false, {}, [], " -flag", "a/b", "a b", "\tvalid", "valid\n", "x".repeat(129)]) {
      expect(() => parseCloudExecutionTarget({ provider, projectId })).toThrow(/projectId/);
    }
  });

  it("trims names and returns only the provider's launch fields", () => {
    expect(parseCloudExecutionTarget({ provider: "codex", envId: "  asenvcfg_42 ", threadId: "t" }))
      .toEqual({ provider: "codex", envId: "asenvcfg_42" });
    expect(parseCloudExecutionTarget({ provider: "agy", project: "  项目 A ", conversationId: "c" }))
      .toEqual({ provider: "agy", project: "项目 A" });
  });

  it("allows the provider to select its default target", () => {
    for (const value of [undefined, null, "", "  "]) {
      expect(parseCloudExecutionTarget({ provider: "codex", envId: value })).toStrictEqual({ provider: "codex" });
      expect(parseCloudExecutionTarget({ provider: "agy", project: value })).toStrictEqual({ provider: "agy" });
    }
  });

  it("throws on missing, non-object and unsupported targets", () => {
    for (const value of [undefined, null, false, 1, "codex", [], {}, { provider: "unknown" }, { provider: "gemini" }]) {
      expect(() => parseCloudExecutionTarget(value)).toThrow();
    }
  });

  it("rejects another provider's fields even when its own target is valid", () => {
    expect(() => parseCloudExecutionTarget({ provider: "codex", envId: "env", project: "A" })).toThrow();
    expect(() => parseCloudExecutionTarget({ provider: "agy", project: "A", envId: "env" })).toThrow();
  });

  it("throws on malformed names, including whitespace-prefixed flags and leading/trailing control characters", () => {
    for (const value of [true, 1, {}, [], "  --help", "\tvalid", "valid\n", "\r\n", ...invalidNames]) {
      expect(() => parseCloudExecutionTarget({ provider: "codex", envId: value })).toThrow();
      expect(() => parseCloudExecutionTarget({ provider: "agy", project: value })).toThrow();
    }
  });
});

describe("parseCloudSessionRef", () => {
  const codex = { provider: "codex", envId: "asenvcfg_1", threadId: "thread-1" };
  const agy = { provider: "agy", requestedProject: "项目 A", confirmedProject: "app-1", conversationId: "chat:1" };
  const unknown = { provider: "unknown" };

  it("treats only undefined as local and preserves well-formed cloud references", () => {
    expect(parseCloudSessionRef(undefined, "codex")).toBeUndefined();
    expect(parseCloudSessionRef({ provider: "codex" })).toStrictEqual({ provider: "codex" });
    expect(parseCloudSessionRef({ provider: "agy" })).toStrictEqual({ provider: "agy" });
    expect(parseCloudSessionRef(codex, "codex")).toEqual(codex);
    expect(parseCloudSessionRef(agy, "antigravity")).toEqual(agy);
    expect(parseCloudSessionRef(codex)).not.toBe(codex);
    expect(parseCloudSessionRef(agy)).not.toBe(agy);
  });

  it.each([codex, agy])("preserves optional project metadata alongside $provider identifiers", (cloud) => {
    for (const meta of [projectMeta, { projectId: projectMeta.projectId }, { projectName: "名".repeat(120) }, { repo: "o/r" }]) {
      const ref = { ...cloud, ...meta };
      expect(parseCloudSessionRef(ref)).toStrictEqual(ref);
    }
  });

  it.each([codex, agy])("degrades the entire $provider reference for corrupt project metadata", (cloud) => {
    const invalidFields = {
      projectId: [null, 1, "", " cp_42 ", "-flag", "a/b", "cp_42\n", "x".repeat(129)],
      projectName: [null, 1, "", " padded ", "a\0b", "a\u007fb", "名".repeat(121)],
      repo: [null, 1, "", "repo", "o/r/extra", "https://github.com/o/r", "o/r\n", "o/" + "a".repeat(101)],
    };
    for (const [field, values] of Object.entries(invalidFields)) {
      for (const value of values) {
        expect(parseCloudSessionRef({ ...cloud, ...projectMeta, [field]: value })).toStrictEqual(unknown);
      }
    }
  });

  it("keeps corrupt values and future providers cloud-only", () => {
    for (const value of [null, 0, false, "", "codex", [], [codex], {}, { provider: "future" }, { ...unknown, envId: "x" }]) {
      expect(parseCloudSessionRef(value)).toStrictEqual(unknown);
    }
  });

  it("degrades the whole reference if any persisted identifier is invalid", () => {
    for (const value of [null, false, 1, {}, [], "", " padded ", ...invalidNames]) {
      for (const field of ["envId", "threadId"]) {
        expect(parseCloudSessionRef({ ...codex, [field]: value }, "codex")).toStrictEqual(unknown);
      }
      for (const field of ["requestedProject", "confirmedProject", "conversationId"]) {
        expect(parseCloudSessionRef({ ...agy, [field]: value }, "antigravity")).toStrictEqual(unknown);
      }
    }
  });

  it("rejects provider and agent mismatches, including Gemini for AGY", () => {
    expect(parseCloudSessionRef(codex, "antigravity")).toStrictEqual(unknown);
    expect(parseCloudSessionRef(codex, "claude")).toStrictEqual(unknown);
    expect(parseCloudSessionRef(agy, "codex")).toStrictEqual(unknown);
    expect(parseCloudSessionRef(agy, "gemini")).toStrictEqual(unknown);
  });
});

describe("cloudRefFromTarget", () => {
  it("falls back to the requested project ID and omits absent metadata", () => {
    expect(cloudRefFromTarget({ provider: "codex", projectId: "cp_1" }))
      .toStrictEqual({ provider: "codex", projectId: "cp_1" });
    expect(cloudRefFromTarget({ provider: "agy", projectId: "cp_2", project: "remote A" }))
      .toStrictEqual({ provider: "agy", projectId: "cp_2", requestedProject: "remote A" });
    expect(cloudRefFromTarget({ provider: "codex" })).toStrictEqual({ provider: "codex" });
    expect(cloudRefFromTarget({ provider: "agy" })).toStrictEqual({ provider: "agy" });
  });

  it("uses the resolved project identity while retaining each provider's launch settings", () => {
    const project = { id: projectMeta.projectId, name: projectMeta.projectName, repo: projectMeta.repo };
    expect(cloudRefFromTarget({ provider: "codex", envId: "asenvcfg_1", projectId: "cp_old" }, project))
      .toStrictEqual({ provider: "codex", envId: "asenvcfg_1", ...projectMeta });
    expect(cloudRefFromTarget({ provider: "agy", project: "remote A" }, project))
      .toStrictEqual({ provider: "agy", requestedProject: "remote A", ...projectMeta });
  });
});

describe("sessionCapabilities", () => {
  const localOnlyCapabilities = (allowed: boolean) => ({
    canUseLocalTranscript: allowed,
    canAutoTitle: allowed,
    canHandoffToChat: allowed,
    canAdoptByBot: allowed,
    canPasteLocalImagePath: allowed,
    canSleepWorktree: allowed,
    canQuickDeleteWorktree: allowed,
    canAutoResume: allowed,
  });

  it("keeps local capabilities for sessions without cloud metadata", () => {
    for (const session of [undefined, null, {}]) {
      expect(sessionCapabilities(session)).toEqual({
        isCloud: false, ...localOnlyCapabilities(true), canMobileWriteTerminal: true,
      });
    }
  });

  it.each([
    ["codex", true, CODEX_CLOUD_WEB_URL],
    ["agy", true, AGY_CLOUD_WEB_URL],
    ["unknown", false, undefined],
  ] as const)("blocks local workflows for %s and gates mobile writes by provider", (provider, canMobileWriteTerminal, webClientUrl) => {
    expect(sessionCapabilities({ cloud: { provider } })).toEqual({
      isCloud: true,
      cloudProvider: provider,
      ...localOnlyCapabilities(false),
      canMobileWriteTerminal,
      webClientUrl,
    });
  });
});

describe("estimateBase64Bytes", () => {
  it("accounts for padding and the 4 MiB encoded size boundary", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(estimateBase64Bytes)).toEqual([4, 4, 4, 8, 8, 8, 12]);
    expect(estimateBase64Bytes(3 * 1024 * 1024)).toBe(CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES);
    expect(estimateBase64Bytes(3 * 1024 * 1024 + 1)).toBe(CODEX_CLOUD_MAX_IMAGES_BASE64_BYTES + 4);
  });

  it("returns zero for non-positive and non-finite sizes", () => {
    for (const value of [0, -1, NaN, Infinity, -Infinity]) expect(estimateBase64Bytes(value)).toBe(0);
  });
});
