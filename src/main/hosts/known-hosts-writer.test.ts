import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeUplinkKnownHosts, resolveKnownHostsPath, syntheticAddress, writeVerifiedKnownHosts } from "./known-hosts-writer";

const uplinkHostId = "host_1234567890abcdef";
const host = syntheticAddress(uplinkHostId);
const key = (byte: number) => "ssh-ed25519 " + Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, byte),
]).toString("base64");
const target = { uplinkHostId, sshPort: 22, username: "dev" };
let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "elo-hosts-"));
  path = join(dir, "known_hosts");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("OpenSSH known_hosts", () => {
  it("uses the destination-specific ssh -G path, and falls back only when absent", async () => {
    const sshPath = join(dir, "ssh");
    await writeFile(sshPath, `#!/bin/sh
[ "$*" = "-G -p 22 -l dev -- ${host}" ] || exit 1
echo 'userknownhostsfile ~/.ssh/%h-%p-%r /second'
`, { mode: 0o700 });
    expect(await resolveKnownHostsPath({ ...target, sshPath })).toBe(join(homedir(), ".ssh", host + "-22-dev"));
    await writeFile(sshPath, "#!/bin/sh\necho 'userknownhostsfile /tmp/known hosts /tmp/other'\n");
    expect(await resolveKnownHostsPath({ ...target, sshPath })).toBe("/tmp/known hosts");
    await writeFile(sshPath, "#!/bin/sh\necho 'UserKnownHostsFile none'\n");
    await expect(resolveKnownHostsPath({ ...target, sshPath })).rejects.toThrow(/Unsupported/);
    expect(await resolveKnownHostsPath({ ...target, sshPath: "/usr/bin/false" })).toBe(join(homedir(), ".ssh", "known_hosts"));
  });

  it("retains unrelated bytes, aliases, directives and other ports while updating hashed and plain records", async () => {
    const salt = Buffer.alloc(20, 9);
    const hash = createHmac("sha1", salt).update(host).digest("base64");
    const unchanged = `# 其他\r\n@revoked ${host} ${key(5)}\nother ${key(6)}\n`;
    await writeFile(path, unchanged + `|1|${salt.toString("base64")}|${hash} ${key(1)}\n${host},alias ${key(2)} comment`);
    const dest = { ...target, knownHostsPath: path };
    const other = { ...dest, sshPort: 2022 };
    await Promise.all([writeVerifiedKnownHosts(dest, [key(3), key(3)]), writeVerifiedKnownHosts(other, [key(4)])]);
    await writeVerifiedKnownHosts(dest, [key(3)]);
    const contents = await readFile(path, "utf8");
    expect(contents.startsWith(unchanged + "alias " + key(2) + " comment\n")).toBe(true);
    expect(contents).not.toContain(key(1));
    expect(contents.split(key(3))).toHaveLength(2);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(execFileSync("ssh-keygen", ["-F", "[" + host + "]:2022", "-f", path], { encoding: "utf8" })).toContain(key(4));
    await removeUplinkKnownHosts(other);
    expect(await readFile(path, "utf8")).toBe(unchanged + "alias " + key(2) + " comment\n" + host + " " + key(3) + " elo-uplink\n");
  });

  it("rejects symlinks, malformed keys and multiline injections without replacing anything", async () => {
    const dest = { ...target, knownHostsPath: path };
    const other = join(dir, "untouched");
    await writeFile(other, "existing");
    await symlink(other, path);
    await expect(writeVerifiedKnownHosts(dest, [key(1)])).rejects.toThrow(/Unsafe/);
    await expect(writeVerifiedKnownHosts({ ...dest, uplinkHostId: "*" }, [key(1)])).rejects.toThrow(/ID/);
    for (const invalid of [[], ["ssh-ed25519 AAAA"], [key(1) + "\n* " + key(2)], ["@cert-authority * " + key(2)]]) {
      await expect(writeVerifiedKnownHosts(dest, invalid)).rejects.toThrow(/host key/);
    }
    expect(await readFile(other, "utf8")).toBe("existing");
  });
});
