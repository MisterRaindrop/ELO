import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildUpOneLiner, computeUpAttestationMac, ensureUpSshKey, PendingUpTickets, verifyUpAttestationMac,
  type PendingUpTicket, type UpTicket,
} from "./pending-up-tickets";

const key = (byte: number) => "ssh-ed25519 " + Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, byte),
]).toString("base64");
const secret = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64url");
const tokenHash = "3490f80401886d12f3861ec190f5c16419b26345497a92bc4530e22f5d8b4295";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const ticket: UpTicket = {
  v: 1, space_id: "spc_123", relay_url: "https://relay.example", join_token: "a1".repeat(32),
  attest_secret: secret, initial_client_pub: Buffer.alloc(32, 252).toString("base64"),
  initial_ssh_pub: key(1), auto_ssh_key: true,
};

describe("up attestation", () => {
  // Same two fixtures as crates/elo-uplink/tests/up/unit.rs. Exercise off-ASCII
  // lengths, unsorted keys, nontrivial big-endian port bytes and the empty LP.
  it.each([
    [key(1) + " 测试🦊", "e396fcf337f21f6581454b79f2ff4082c7cac1eed5d114a09e1462d5b986f2a2"],
    [undefined, "c989d23ae9ca9a4ba24b97e63d462df4ba9758d3fd4492177e32f40a96c3aa8d"],
  ])("matches the Rust v1 vector with initial key %s", (initialSshPub, expected) => {
    const input = {
      spaceId: ticket.space_id, tokenHash, initialClientPub: ticket.initial_client_pub, initialSshPub,
      noisePubKey: Buffer.alloc(32, 251).toString("base64"), sshUser: "用户", sshLoopbackPort: 0x1234,
      sshHostKeys: [key(42), key(13)],
    };
    expect(computeUpAttestationMac(secret, input)).toBe(expected);
    expect(verifyUpAttestationMac(secret, input, expected)).toBe(true);
    expect(input.sshHostKeys[0]).toBe(key(42));
    for (const change of [{ sshUser: "other" }, { tokenHash: "a" }, { sshLoopbackPort: 22 }, { sshHostKeys: [key(42)] }]) {
      expect(verifyUpAttestationMac(secret, { ...input, ...change }, expected)).toBe(false);
    }
    expect(verifyUpAttestationMac(secret.slice(1), input, expected)).toBe(false);
    expect(verifyUpAttestationMac(secret, input, expected + "z")).toBe(false);
  });
});

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "elo-up-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("retains active tickets across restarts regardless of registration expiry, and never resurrects a cancellation", async () => {
  const entry = (id: string): PendingUpTicket => ({
    summary: {
      ticketId: id, tokenHash, spaceId: ticket.space_id, relayUrl: ticket.relay_url, autoSshKey: true,
      command: "one line", stage: "waiting-remote", createdAt: "2020-01-01T00:00:00.000Z",
      registrationExpiresAt: "2020-01-01T00:10:00.000Z",
    },
    clientId: "client", attestSecret: secret, initialClientPub: ticket.initial_client_pub,
  });
  const store = new PendingUpTickets(dir);
  const one = entry("76ee3833-b974-46ff-ad15-a6b529407357");
  const two = entry("76ee3833-b974-46ff-ad15-a6b529407358");
  await Promise.all([store.save(one, true), store.save(two, true)]);
  expect(await readdir(dir)).toEqual(["pending-up-tickets.json"]);
  if (process.platform !== "win32") {
    expect((await stat(join(dir, "pending-up-tickets.json"))).mode & 0o777).toBe(0o600);
  }
  const reopened = new PendingUpTickets(dir);
  expect(await reopened.list()).toEqual([one, two]);
  await reopened.remove(one.summary.ticketId);
  await expect(reopened.save(one)).rejects.toThrow(/inactive/);
  expect(await store.list()).toEqual([two]);
});

describe.skipIf(process.platform === "win32")("local OpenSSH and shell compatibility", () => {
  it("publishes one passphrase-free, profile-local OpenSSH key even with concurrent generation", async () => {
    const [first, second] = await Promise.all([ensureUpSshKey(dir), ensureUpSshKey(dir)]);
    expect(first).toEqual(second);
    expect(first.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+$/u);
    expect((await stat(first.privateKeyPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(first.privateKeyPath, "utf8")).toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(execFileSync("ssh-keygen", ["-y", "-P", "", "-f", first.privateKeyPath], { encoding: "utf8" }).trim())
      .toBe(first.publicKey);
    await rm(first.privateKeyPath + ".pub");
    expect(await ensureUpSshKey(dir)).toEqual(first);
    expect(await readFile(first.privateKeyPath + ".pub", "utf8")).toBe(first.publicKey + "\n");
    expect((await ensureUpSshKey(join(dir, "second"))).publicKey).not.toEqual(first.publicKey);
  });

  it.each([
    ["x86_64", "public"], ["arm64", "enterprise"], ["aarch64", "pinned"],
  ])("runs the %s / %s command with real hashing, tar and isolated stdin", async (machine, trust) => {
    const program = async (name: string, script: string) =>
      writeFile(join(dir, name), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
    await program("uname", "echo " + machine);
    await program("elo-uplink", 'printf "%s\\n" "$@" > "$HOME/args"; cat > "$HOME/stdin"');
    await program("curl", 'printf "%s\\n" "$@" > "$HOME/request"; while [ "$1" != -o ]; do shift; done; cp "$HOME/archive" "$2"');
    await program("tar", 'touch "$HOME/extracted"; exec /usr/bin/tar "$@"');
    execFileSync("/usr/bin/tar", ["-czf", "archive", "elo-uplink"], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const hash = sha256(await readFile(join(dir, "archive")));
    const hashes = { x64: machine === "x86_64" ? hash : "0".repeat(64), arm64: machine !== "x86_64" ? hash : "1".repeat(64) };
    const wire = trust === "pinned" ? { ...ticket, fingerprint: "f".repeat(64), relay_url: "https://192.0.2.1" } : ticket;
    const ca = trust === "enterprise" ? "/tmp/ca '$(touch injected).pem" : undefined;
    const command = buildUpOneLiner(wire, hashes, { sshPort: 2222, customCaCertPath: ca });
    expect(command).not.toContain("\n");
    expect(command.includes("-fsSLk")).toBe(trust === "pinned");
    const run = () => spawnSync("/bin/sh", ["-c", command], {
      cwd: dir, encoding: "utf8", timeout: 5000, env: { HOME: dir, PATH: dir + ":/bin:/usr/bin" },
    });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(dir, ".moshi/uplink/current/elo-uplink"));
    const request = await readFile(join(dir, "request"), "utf8");
    expect(request).toContain(wire.relay_url + "/dl/" + hash);
    expect(request).not.toContain(secret);
    const args = await readFile(join(dir, "args"), "utf8");
    expect(args).toBe("up\n--stdin\n--ssh-port\n2222\n" + (ca ? "--ca-cert\n" + ca + "\n" : ""));
    if (ca) expect(request).toContain("--cacert\n" + ca);
    expect(await readdir(dir)).not.toContain("injected");
    const encoded = (await readFile(join(dir, "stdin"), "utf8")).trim();
    expect(JSON.parse(Buffer.from(encoded, "base64url").toString())).toEqual(wire);
    await rm(join(dir, "extracted"));
    await writeFile(join(dir, "archive"), "tampered");
    expect(run().status).not.toBe(0);
    expect(await readdir(dir)).not.toContain("extracted");
  });

  it("includes --with-core in the generated up command when enabled", () => {
    const command = buildUpOneLiner(
      {
        v: 1,
        space_id: "spc_home",
        relay_url: "https://relay.example.com",
        join_token: "a".repeat(64),
        attest_secret: "b".repeat(43),
        initial_client_pub: "c".repeat(43) + "=",
        auto_ssh_key: true,
      },
      { x64: "1".repeat(64), arm64: "2".repeat(64) },
      { withCore: true, sshPort: 2222 },
    );
    expect(command).toContain('up --stdin --with-core --ssh-port 2222');
  });
});
