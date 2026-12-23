import { describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import {
  parseDirectoryListing,
  REMOTE_DIRECTORY_ENTRY_LIMIT,
  parseFileContent,
  REMOTE_TEXT_FILE_LIMIT_BYTES,
  RemoteFileService,
} from "./RemoteFileService";

const host: HostRecord = {
  id: "host-1",
  displayName: "host-b",
  address: "192.0.2.20",
  sshPort: 22,
  username: "root",
  authKind: "ssh-agent",
  preferredTransport: "mosh",
  createdAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z",
};

function b64(value: string): string {
  return Buffer.from(value).toString("base64");
}

describe("RemoteFileService", () => {
  it("lists directories with arbitrary names through an encoded protocol", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: [
        `OK\t${b64("/srv/project")}`,
        `ENTRY\t${b64("src")}\tdirectory\t4096\t1789000000\t0`,
        `ENTRY\t${b64("a\tb.md")}\tfile\t12\t1789000001\t1`,
        "",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    });
    const service = new RemoteFileService({ run } satisfies RemoteCommandRunner);

    await expect(service.list(host, "/srv/project; touch /tmp/nope")).resolves.toMatchObject({
      path: "/srv/project",
      parentPath: "/srv",
      entries: [
        { name: "src", path: "/srv/project/src", kind: "directory" },
        { name: "a\tb.md", path: "/srv/project/a\tb.md", kind: "file", symbolicLink: true },
      ],
    });
    expect(run.mock.calls[0][1].at(-1)).toBe("/srv/project; touch /tmp/nope");
    expect(run.mock.calls[0][1][2]).not.toContain("touch /tmp/nope");
  });

  it("decodes UTF-8 text and classifies binary or oversized content", () => {
    expect(parseFileContent("/tmp/a.md", `OK\t6\t1789000000\n${b64("你好")}`))
      .toMatchObject({ kind: "text", content: "你好", size: 6 });
    expect(parseFileContent("/tmp/a.bin", `OK\t3\t1789000000\n${Buffer.from([1, 0, 2]).toString("base64")}`))
      .toMatchObject({ kind: "binary", size: 3 });
    expect(parseFileContent("/tmp/large", `TOO_LARGE\t9999999\t1789000000\n`))
      .toEqual(expect.objectContaining({
        kind: "too-large",
        size: 9_999_999,
        limitBytes: REMOTE_TEXT_FILE_LIMIT_BYTES,
      }));
  });

  it("rejects changed files and malformed directory entries", () => {
    expect(() => parseFileContent("/tmp/a", `OK\t4\t0\n${b64("abc")}`))
      .toThrow("changed while it was being read");
    expect(() => parseDirectoryListing(`OK\t${b64("/tmp")}\nENTRY\tbad!\tfile\t1\t0\t0\n`))
      .toThrow("base64");
    expect(parseDirectoryListing(`OK\t${b64("/tmp")}\nLIMIT\n`)).toMatchObject({
      path: "/tmp",
      entries: [],
      truncated: true,
    });
    expect(REMOTE_DIRECTORY_ENTRY_LIMIT).toBe(5_000);
  });

  it("deletes one explicit remote target and protects the remote root", async () => {
    const run = vi.fn().mockResolvedValue({
      stdout: "OK\tdirectory\n",
      stderr: "",
      exitCode: 0,
    });
    const service = new RemoteFileService({ run } satisfies RemoteCommandRunner);

    await expect(service.remove(host, "/srv/project/old folder")).resolves.toEqual({
      remotePath: "/srv/project/old folder",
      kind: "directory",
    });
    expect(run.mock.calls[0][1].at(-1)).toBe("/srv/project/old folder");
    expect(run.mock.calls[0][1][2]).not.toContain("old folder");
    await expect(service.remove(host, "/")).rejects.toThrow("root directory");
    await expect(service.remove(host, "/srv/project/link/")).rejects.toThrow("Invalid remote");
    expect(run).toHaveBeenCalledOnce();
  });
});
