import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseLine, readSshConfig, SshConfigFileTooLarge, type SshConfigSource } from "./ssh-config";

const HOME = "/Users/tester";
const toKey = (value: string): string => value.replace(/\\/gu, "/").replace(/^[A-Za-z]:/u, "");

/** Fixture files only: the tests never touch the real ~/.ssh. */
function source(files: Record<string, string>, extra: Partial<SshConfigSource> = {}): SshConfigSource & { read: ReturnType<typeof vi.fn> } {
  const normalized = Object.fromEntries(Object.entries(files).map(([k, v]) => [toKey(k), v]));
  const read = vi.fn(async (path: string) => normalized[toKey(path)]);
  return {
    read,
    list: async (directory) => {
      const dir = toKey(directory);
      return Object.keys(normalized)
        .filter((path) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/"))
        .map((path) => path.slice(dir.length + 1));
    },
    ...extra,
  } as SshConfigSource & { read: ReturnType<typeof vi.fn> };
}

const read = (files: Record<string, string>, extra?: Partial<SshConfigSource>) =>
  readSshConfig({ home: HOME, localUser: "tester", source: source(files, extra) });

describe("readSshConfig", () => {
  it("lists each concrete Host alias with the values ssh would use, skipping wildcards and negations", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: [
        "# comment",
        "Host bench-01 bench",
        "  HostName bench-01.lab.example",
        "  User dev",
        "  IdentityFile ~/.ssh/id_ed25519",
        "",
        "Host gpu-box",
        "  HostName=gpu-box.lab.example",
        "  Port 2200",
        "",
        "Host *.internal !secret.internal",
        "  User ops",
        "",
        "Host !nope",
        "  User nobody",
        "",
        "Host *",
        "  User fallback",
        "  IdentityFile %d/.ssh/fallback_key",
        "  Port 22",
      ].join("\n"),
    });
    expect(result.found).toBe(true);
    expect(result.path).toBe("~/.ssh/config");
    expect(result.entries).toEqual([
      { alias: "bench-01", otherAliases: ["bench"], hostName: "bench-01.lab.example", user: "dev", port: 22, identityFile: resolve(`${HOME}/.ssh/id_ed25519`) },
      // The trailing `Host *` block supplies what gpu-box leaves unset; its own Port wins.
      { alias: "gpu-box", hostName: "gpu-box.lab.example", user: "fallback", port: 2200, identityFile: `${resolve(HOME)}/.ssh/fallback_key` },
    ]);
    expect(result.notes).toEqual([]);
  });

  it("takes the first value of each keyword, like ssh, and applies lines before the first Host to every alias", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: [
        "User early",
        "Host alpha",
        "  User late",
        "  HostName alpha.example",
        "  HostName ignored.example",
        "  IdentityFile ~/.ssh/first",
        "  IdentityFile ~/.ssh/second",
      ].join("\n"),
    });
    expect(result.entries).toEqual([
      { alias: "alpha", hostName: "alpha.example", user: "early", identityFile: resolve(`${HOME}/.ssh/first`) },
    ]);
  });

  it("matches Host patterns without regard to case and honours negation inside a pattern list", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: [
        "Host web secret",
        "  HostName %h.corp.example",
        "Host * !SECRET",
        "  User shared",
      ].join("\n"),
    });
    expect(result.entries).toEqual([{ alias: "web", otherAliases: ["secret"], hostName: "web.corp.example", user: "shared" }]);
  });

  it("keeps quoted values, drops trailing comments and accepts Keyword=value", async () => {
    expect(parseLine("  IdentityFile \"~/.ssh/my key\"  # work")).toEqual({ keyword: "identityfile", args: ["~/.ssh/my key"] });
    expect(parseLine("Port=2222")).toEqual({ keyword: "port", args: ["2222"] });
    expect(parseLine("HostName = example.com")).toEqual({ keyword: "hostname", args: ["example.com"] });
    expect(parseLine("   # just a comment")).toBeUndefined();
    expect(parseLine("")).toBeUndefined();
  });

  it("says there is no file instead of failing when ~/.ssh/config does not exist", async () => {
    expect(await read({})).toEqual({ path: "~/.ssh/config", found: false, entries: [], notes: [] });
  });

  it("follows a simple Include inside the home directory, relative ones from ~/.ssh, with * in the file name", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: "Include config.d/*\nInclude ~/.orbstack/ssh/config\nHost main\n  User me\n",
      [`${HOME}/.ssh/config.d/b-work`]: "Host work-b\n  HostName b.example\n",
      [`${HOME}/.ssh/config.d/a-work`]: "Host work-a\n  HostName a.example\n",
      [`${HOME}/.ssh/config.d/.hidden`]: "Host hidden\n",
      [`${HOME}/.orbstack/ssh/config`]: "Host orb\n  HostName 127.0.0.1\n  Port 32222\n",
    });
    expect(result.entries.map((entry) => entry.alias)).toEqual(["work-a", "work-b", "orb", "main"]);
    expect(result.entries.find((entry) => entry.alias === "orb")).toEqual({ alias: "orb", hostName: "127.0.0.1", port: 32222 });
    expect(result.notes).toEqual([]);
  });

  it("does not follow an Include outside the home directory, a complex pattern, a cycle or one too deep, and says so", async () => {
    const files: Record<string, string> = {
      [`${HOME}/.ssh/config`]: [
        "Include /etc/ssh/ssh_config.d/*",
        "Include ../../../etc/hosts",
        "Include conf.{a,b}",
        "Include */config",
        "Include missing.conf",
        "Include loop",
        "Include deep1",
        "Host ok",
      ].join("\n"),
      [`${HOME}/.ssh/loop`]: "Include loop\nHost looped\n",
      [`${HOME}/.ssh/deep1`]: "Include deep2",
      [`${HOME}/.ssh/deep2`]: "Include deep3",
      [`${HOME}/.ssh/deep3`]: "Include deep4",
      [`${HOME}/.ssh/deep4`]: "Include deep5",
      [`${HOME}/.ssh/deep5`]: "Host too-deep",
    };
    const files$ = source(files);
    const result = await readSshConfig({ home: HOME, localUser: "tester", source: files$ });
    expect(result.entries.map((entry) => entry.alias)).toEqual(["looped", "ok"]);
    expect(result.notes).toEqual([
      { kind: "include-outside-home", detail: "/etc/ssh/ssh_config.d/*" },
      { kind: "include-outside-home", detail: "../../../etc/hosts" },
      { kind: "include-pattern-unsupported", detail: "conf.{a,b}" },
      { kind: "include-pattern-unsupported", detail: "*/config" },
      { kind: "include-missing", detail: "~/.ssh/missing.conf" },
      { kind: "include-too-deep", detail: "~/.ssh/deep5" },
    ]);
    // Nothing outside the home directory was even opened.
    expect(files$.read.mock.calls.every(([path]) => toKey(String(path)).startsWith(`${HOME}/`))).toBe(true);
  });

  it("skips Match blocks and notes it, without letting them leak values into the next Host", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: [
        "Host before",
        "Match host *.example exec \"true\"",
        "  User from-match",
        "Host after",
        "  HostName after.example",
      ].join("\n"),
    });
    expect(result.entries).toEqual([{ alias: "before" }, { alias: "after", hostName: "after.example" }]);
    expect(result.notes).toEqual([{ kind: "match-unsupported" }]);
  });

  it("leaves a bad Port out with a note, and does not read files that are too large", async () => {
    const result = await read({ [`${HOME}/.ssh/config`]: "Include big\nHost odd\n  Port 99999\n" }, {
      read: async (path) => {
        if (toKey(path) === `${HOME}/.ssh/big`) throw new SshConfigFileTooLarge(path);
        return toKey(path) === `${HOME}/.ssh/config` ? "Include big\nHost odd\n  Port 99999\n" : undefined;
      },
    });
    expect(result.entries).toEqual([{ alias: "odd" }]);
    expect(result.notes).toEqual([
      { kind: "file-too-large", detail: "~/.ssh/big" },
      { kind: "bad-port", detail: "odd: 99999" },
    ]);
  });

  it("expands %u, %h and %r in IdentityFile and never reads the key file", async () => {
    const files$ = source({
      [`${HOME}/.ssh/config`]: "Host box\n  HostName box.example\n  User deploy\n  IdentityFile ~/.ssh/%u-%r@%h\n",
    });
    const result = await readSshConfig({ home: HOME, localUser: "tester", source: files$ });
    expect(result.entries[0]?.identityFile).toBe(resolve(`${HOME}/.ssh/tester-deploy@box.example`));
    expect(files$.read.mock.calls.map(([path]) => toKey(path))).toEqual([`${HOME}/.ssh/config`]);
  });

  it("does not follow an Include through a symlink out of the home directory, nor one naming a key", async () => {
    const files$ = source({
      [`${HOME}/.ssh/config`]: "Include config.d/*\nInclude id_ed25519\nInclude keys/deploy.pem\nHost ok\n",
      [`${HOME}/.ssh/config.d/linked`]: "Host linked\n",
      [`${HOME}/.ssh/config.d/plain`]: "Host plain\n",
      [`${HOME}/.ssh/id_ed25519`]: `${"-----BEGIN"} OPENSSH PRIVATE KEY-----\n`,
      [`${HOME}/.ssh/keys/deploy.pem`]: `${"-----BEGIN"} RSA PRIVATE KEY-----\n`,
      "/etc/elsewhere": "Host outside\n",
    }, {
      realpath: async (path: string) => toKey(path) === `${HOME}/.ssh/config.d/linked` ? resolve("/etc/elsewhere") : path,
    });
    const result = await readSshConfig({ home: HOME, localUser: "tester", source: files$ });
    expect(result.entries.map((entry) => entry.alias)).toEqual(["plain", "ok"]);
    expect(result.notes).toEqual([
      { kind: "include-outside-home", detail: "~/.ssh/config.d/linked" },
      { kind: "include-key-file", detail: "~/.ssh/id_ed25519" },
      { kind: "include-key-file", detail: "~/.ssh/keys/deploy.pem" },
    ]);
    // Neither the file behind the symlink nor a key was opened.
    expect(files$.read.mock.calls.map(([path]) => toKey(path))).toEqual([`${HOME}/.ssh/config`, `${HOME}/.ssh/config.d/plain`]);
  });

  it("applies a file included at two places at both, and cuts only a file that includes itself", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: "Host alpha\n  Include common.conf\nHost beta\n  Include common.conf\n",
      [`${HOME}/.ssh/common.conf`]: "User deploy\nInclude common.conf\n",
    });
    expect(result.entries).toEqual([{ alias: "alpha", user: "deploy" }, { alias: "beta", user: "deploy" }]);
  });

  it("keeps a Host line's other names, and says when the host is reached through a jump", async () => {
    const result = await read({
      [`${HOME}/.ssh/config`]: [
        "Host corp corp.internal *.corp",
        "  HostName 10.0.0.5",
        "  ProxyJump bastion",
        "Host direct",
        "  ProxyCommand none",
      ].join("\n"),
    });
    expect(result.entries).toEqual([
      { alias: "corp", otherAliases: ["corp.internal"], routed: true, hostName: "10.0.0.5" },
      { alias: "direct" },
    ]);
  });

  it("passes on a failure to read the main file itself", async () => {
    await expect(read({}, { read: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } })).rejects.toThrow("denied");
  });
});
