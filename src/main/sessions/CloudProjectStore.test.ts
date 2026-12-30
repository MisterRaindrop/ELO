import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isValidCloudProjectId } from "../../shared/cloud-sessions";
import { CloudProjectStore } from "./CloudProjectStore";

describe("CloudProjectStore", () => {
  const project = { name: "My project", repo: "owner/repo" };
  const createdAt = "2026-12-28T12:00:00.000Z";
  const updatedAt = "2026-12-29T12:00:00.000Z";
  let dataDirectory: string;
  let store: CloudProjectStore;

  beforeEach(async () => {
    dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "elo-cloud-projects-"));
    store = new CloudProjectStore({ dataDirectory, now: () => Date.parse(createdAt) });
  });

  afterEach(async () => {
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  it("starts empty on ENOENT without creating a file on read", async () => {
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.get("cp_missing")).resolves.toBeUndefined();
    await expect(fs.readdir(dataDirectory)).resolves.toEqual([]);
  });

  it("persists a normalized repo, stable unified ID and trimmed settings for both providers", async () => {
    const localDirectory = path.join(dataDirectory, "Local checkout");
    const saved = await store.save({
      name: "  My project  ",
      repo: "https://github.com/owner/repo.git",
      codexEnvId: " asenvcfg_42 ",
      agyProject: " 远程项目 A ",
      localDirectory: " " + localDirectory + " ",
    });
    expect(saved.id).toMatch(/^cp_.+/u);
    expect(isValidCloudProjectId(saved.id)).toBe(true);
    expect(saved).toStrictEqual({
      ...project, id: saved.id, codexEnvId: "asenvcfg_42", agyProject: "远程项目 A", localDirectory,
      createdAt, updatedAt: createdAt,
    });
    const reopened = new CloudProjectStore({ dataDirectory });
    await expect(reopened.get(saved.id)).resolves.toStrictEqual(saved);
    await expect(reopened.list()).resolves.toStrictEqual([saved]);
  });

  it("deduplicates canonical repos case-insensitively after a restart, preserving ID and creation time", async () => {
    const first = await store.save(project);
    const reopened = new CloudProjectStore({ dataDirectory, now: () => Date.parse(updatedAt) });
    const saved = await reopened.save({ name: "Renamed", repo: "git@github.com:Owner/REPO.git" });
    expect(saved).toStrictEqual({ id: first.id, name: "Renamed", repo: "Owner/REPO", createdAt, updatedAt });
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toStrictEqual([saved]);
  });

  it.each(["localDirectory", "localPath"])("keeps omitted settings and %s when two creates target the same repo", async (pathField) => {
    const settings = { ...project, codexEnvId: "env", agyProject: "remote", [pathField]: dataDirectory, defaultBranch: "develop" };
    const [first, second] = await Promise.all([
      store.save(settings),
      store.save({ repo: "git@github.com:Owner/REPO.git" }),
    ]);
    expect(first).toMatchObject(settings);
    expect(second).toStrictEqual({ ...first, repo: "Owner/REPO" });
    const reopened = new CloudProjectStore({ dataDirectory, now: () => Date.parse(createdAt) });
    await expect(reopened.save({ ...project, name: "Renamed", agyProject: "changed" }))
      .resolves.toStrictEqual({ ...first, name: "Renamed", agyProject: "changed" });
  });

  it("rejects an edit queued after deletion without recreating the project", async () => {
    const first = await store.save(project);
    const removed = store.remove(first.id);
    const edited = store.save({ ...first, name: "Stale edit" });
    await expect(removed).resolves.toBe(true);
    await expect(edited).rejects.toThrow("Cloud project not found");
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toEqual([]);
  });

  it("rejects moving a project onto another project's canonical repository", async () => {
    const first = await store.save(project);
    const second = await store.save({ name: "Other", repo: "owner/other" });
    await expect(store.save({ ...second, repo: "https://github.com/Owner/REPO.git" }))
      .rejects.toThrow("A cloud project for this repository already exists");
    await expect(store.list()).resolves.toStrictEqual([first, second]);
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toStrictEqual([first, second]);
  });

  it("updates a project by ID across a repo move and clears blank optional settings", async () => {
    const first = await store.save({ ...project, codexEnvId: "env", agyProject: "remote", localDirectory: dataDirectory });
    const reopened = new CloudProjectStore({ dataDirectory, now: () => Date.parse(updatedAt) });
    const saved = await reopened.save({
      id: first.id, name: "Moved", repo: "new-owner/new-repo", codexEnvId: "", agyProject: " ", localDirectory: "",
    });
    expect(saved).toStrictEqual({ id: first.id, name: "Moved", repo: "new-owner/new-repo", createdAt, updatedAt });
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toStrictEqual([saved]);
  });

  it("serializes saves and removes only the requested ID across reloads", async () => {
    const [one, two] = await Promise.all([store.save(project), store.save({ name: "Other", repo: "owner/other" })]);
    expect(one.id).not.toBe(two.id);
    await expect(store.list()).resolves.toEqual([one, two]);
    await expect(store.remove("bad/id")).resolves.toBe(false);
    await expect(store.remove(one.id)).resolves.toBe(true);
    await expect(store.remove(one.id)).resolves.toBe(false);
    const reopened = new CloudProjectStore({ dataDirectory });
    await expect(reopened.get(one.id)).resolves.toBeUndefined();
    await expect(reopened.list()).resolves.toEqual([two]);
    await expect(reopened.remove(two.id)).resolves.toBe(true);
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toEqual([]);
  });

  it("atomically replaces the private file without modifying an open snapshot or leaving temporary files", async () => {
    const first = await store.save(project);
    const snapshot = await fs.open(store.filePath, "r");
    try {
      const second = await store.save({ ...project, name: "Renamed" });
      expect(JSON.parse(await snapshot.readFile("utf8"))).toEqual({ version: 1, projects: [first] });
      expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toEqual({ version: 1, projects: [second] });
      if (process.platform !== "win32") {
        expect((await snapshot.stat()).mode & 0o777).toBe(0o600);
        expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
      }
      await expect(fs.readdir(dataDirectory)).resolves.toEqual(["cloud-projects.json"]);
      await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toEqual([second]);
    } finally {
      await snapshot.close();
    }
  });

  it("cleans up a failed rename and keeps the previous in-memory state", async () => {
    await store.list();
    await fs.mkdir(store.filePath);
    await expect(store.save(project)).rejects.toThrow();
    await expect(fs.readdir(dataDirectory)).resolves.toEqual(["cloud-projects.json"]);
    await expect(store.list()).resolves.toEqual([]);
    await fs.rmdir(store.filePath);
    const saved = await store.save(project);
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toEqual([saved]);
  });

  it.each([
    { field: "repo", invalid: ["repo", "../repo", "owner/..", "owner/repo\n", "https://example.org/o/r"] },
    { field: "id", invalid: ["-option", "bad/id", "cp_1\n", "x".repeat(129)] },
    { field: "name", invalid: ["a\0b", "name\n", "x".repeat(121)] },
    { field: "codexEnvId", invalid: [42, "-flag", "a b", "env\t", "x".repeat(161)] },
    { field: "agyProject", invalid: [42, " -flag", "a\rb", "name\u007f", "x".repeat(161)] },
    { field: "localDirectory", invalid: [42, "relative/path", "../repo", "~/repo", "/tmp/foo\n", "/tmp/a\0b"] },
  ])("rejects invalid $field values without changing the saved project", async ({ field, invalid }) => {
    const first = await store.save(project);
    for (const value of invalid) {
      await expect(store.save({ ...project, id: first.id, [field]: value })).rejects.toThrow();
    }
    await expect(store.list()).resolves.toStrictEqual([first]);
    await expect(new CloudProjectStore({ dataDirectory }).list()).resolves.toStrictEqual([first]);
  });

  it("materializes an idempotent GitHub git stub for Codex Cloud repo detection", async () => {
    const stubDir = await store.ensureRepoStub("https://github.com/Owner/MyRepo.git");
    expect(stubDir.startsWith(store.stubsDirectory + path.sep)).toBe(true);
    expect(path.basename(stubDir)).toBe("MyRepo");
    await expect(fs.readFile(path.join(stubDir, ".git", "HEAD"), "utf8")).resolves.toBe("ref: refs/heads/main\n");
    const config = await fs.readFile(path.join(stubDir, ".git", "config"), "utf8");
    expect(config).toContain("url = https://github.com/Owner/MyRepo.git\n");
    await expect(fs.stat(path.join(stubDir, ".git", "objects"))).resolves.toMatchObject({});
    await expect(fs.stat(path.join(stubDir, ".git", "refs"))).resolves.toMatchObject({});
    if (process.platform !== "win32") {
      expect((await fs.stat(path.join(stubDir, ".git", "config"))).mode & 0o777).toBe(0o600);
    }

    // Calling again is idempotent; distinct owners with the same repo name get separate stub dirs.
    await expect(store.ensureRepoStub("Owner/MyRepo")).resolves.toBe(stubDir);
    const otherOwnerStub = await store.ensureRepoStub("Other/MyRepo");
    expect(otherOwnerStub).not.toBe(stubDir);
    expect(path.basename(otherOwnerStub)).toBe("MyRepo");
    await expect(store.ensureRepoStub("../evil")).rejects.toThrow("GitHub");
  });
});
