import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { LocalCommandRunner } from "../remote/local-runner";
import { GitReadService, parseRepositoryDiscovery } from "./GitReadService";
import { GitWriteService } from "./git-actions/GitWriteService";
import { HostCommandRunner } from "./git-actions/host-command";

const host = { id: "local" } as HostRecord;

describe("Git workbench host paths", () => {
  it.each(["C:/Users/Test User/repo", "C:\\Users\\Test User\\repo", "\\\\server\\share\\repo"])(
    "accepts the absolute root %s and passes it as a separate argument",
    async (root) => {
      const encoded = Buffer.from(root).toString("base64");
      expect(parseRepositoryDiscovery(["OK", encoded, encoded].join("\t"))).toEqual({ directory: root, repositoryPath: root });
      const run = vi.fn(async () => ({ exitCode: 0, stdout: "\nMOSHI_RESULT\t0\t0\t\t\n", stderr: "" }));
      const commands = new HostCommandRunner({ run });
      await expect(commands.run(host, { cwd: root, argv: ["git", "status"] })).resolves.toMatchObject({ exitCode: 0 });
      expect(run).toHaveBeenCalledWith(host, expect.arrayContaining([root, "git", "status"]), expect.anything());
    },
  );

  it.each(["..\\outside.txt", "\\rooted.txt", "D:relative.txt", "D:\\absolute.txt"])(
    "rejects the Windows path %s when a repository-relative path is required",
    async (path) => {
      const run = vi.fn();
      const root = "C:/repo";
      await expect(new GitReadService({ run }).diff(host, root, path)).rejects.toThrow("stay inside");
      await expect(new GitWriteService(new HostCommandRunner({ run })).stage(host, root, [path])).rejects.toThrow("文件路径无效");
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("reads and stages a file in a real local Git repository with spaces in its path", async () => {
    const root = await mkdtemp(join(tmpdir(), "elo git path "));
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(root, "absent.gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const runner = new LocalCommandRunner({ env });
    const read = new GitReadService(runner);
    const write = new GitWriteService(new HostCommandRunner(runner));
    try {
      await runner.run(host, ["git", "init", "--quiet", "-b", "main", root]);
      await writeFile(join(root, "a b.txt"), "fixture\n");
      const before = await read.inspect(host, root);
      expect(before.branch).toBe("main");
      expect(before.changes).toEqual([expect.objectContaining({ path: "a b.txt", indexStatus: "?" })]);
      if (process.platform === "win32") {
        expect(win32.normalize(before.repositoryPath!).toLowerCase()).toBe(win32.normalize(root).toLowerCase());
      }
      await write.stage(host, before.repositoryPath!, ["a b.txt"]);
      expect((await read.inspect(host, root)).changes).toEqual([expect.objectContaining({ path: "a b.txt", indexStatus: "A" })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
