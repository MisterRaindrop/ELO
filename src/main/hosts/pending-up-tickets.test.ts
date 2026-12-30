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

const linux = { x64: "0".repeat(64), arm64: "1".repeat(64) };
const multiPlatform = { ...linux, darwinArm64: "2".repeat(64), darwinX64: "3".repeat(64) };

it("guards Linux-only archives by OS before matching either CPU", () => {
  const command = buildUpOneLiner(ticket, linux);
  expect(command).toMatch(/^\(case "\$\(uname -s\):\$\(uname -m\)" in Darwin:\*\)/u);
  expect(command).toContain(`*:x86_64) h=${linux.x64};; *:aarch64|*:arm64) h=${linux.arm64};;`);
  expect(() => buildUpOneLiner(ticket, {})).toThrow(/Missing Uplink archives/);
});

it.each(["x64", "arm64", "darwinArm64", "darwinX64"])("validates every supplied %s digest", (field) => {
  for (const value of ["", "0".repeat(64) + "; exit 0"]) {
    expect(() => buildUpOneLiner(ticket, { ...multiPlatform, [field]: value })).toThrow();
  }
});

describe.skipIf(process.platform === "win32")("local OpenSSH and shell compatibility", () => {
  const program = async (name: string, script: string) =>
    writeFile(join(dir, name), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
  const run = (command: string) => {
    const result = spawnSync("/bin/sh", ["-c", command], {
      cwd: dir, encoding: "utf8", timeout: 20_000, env: { HOME: dir, PATH: dir + ":/bin:/usr/bin" },
    });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Shell terminated by ${result.signal}`);
    return result;
  };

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

  const bundles = { linux, darwin: { darwinArm64: multiPlatform.darwinArm64 }, mixed: multiPlatform };
  // Each case runs the full shell command twice, including the tampered archive check.
  it.each([
    ["Linux", "x86_64", "x64", "public", "linux"], ["Linux", "arm64", "arm64", "enterprise", "linux"],
    ["Linux", "aarch64", "arm64", "pinned", "linux"], ["Darwin", "arm64", "darwinArm64", "public", "darwin"],
    ["Darwin", "arm64", "darwinArm64", "public", "mixed"], ["Darwin", "x86_64", "darwinX64", "public", "mixed"],
    ["Linux", "x86_64", "x64", "public", "mixed"], ["Linux", "aarch64", "arm64", "public", "mixed"],
    ["Linux", "arm64", "arm64", "public", "mixed"],
  ] as const)("runs %s %s using %s (%s, %s bundle) with real hashing, tar and isolated stdin", { timeout: 45_000 }, async (os, machine, archive, trust, bundle) => {
    await program("uname", `if [ "$1" = -s ]; then echo ${os}; else echo ${machine}; fi`);
    await program("elo-uplink", 'printf "%s\\n" "$@" > "$HOME/args"; cat > "$HOME/stdin"');
    await program("curl", 'printf "%s\\n" "$@" > "$HOME/request"; while [ "$1" != -o ]; do shift; done; cp "$HOME/archive" "$2"');
    await program("tar", 'touch "$HOME/extracted"; exec /usr/bin/tar "$@"');
    execFileSync("/usr/bin/tar", ["-czf", "archive", "elo-uplink"], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const hash = sha256(await readFile(join(dir, "archive")));
    const hashes = { ...bundles[bundle], [archive]: hash };
    const wire = trust === "pinned" ? { ...ticket, fingerprint: "f".repeat(64), relay_url: "https://192.0.2.1" } : ticket;
    const ca = trust === "enterprise" ? "/tmp/ca '$(touch injected).pem" : undefined;
    const command = buildUpOneLiner(wire, hashes, { sshPort: 2222, customCaCertPath: ca });
    expect(command).not.toContain("\n");
    expect(command.includes("-fsSLk")).toBe(trust === "pinned");
    const result = run(command);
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
    expect(run(command).status).not.toBe(0);
    expect(await readdir(dir)).not.toContain("extracted");
  });

  it.each([
    ["x86_64", linux], ["arm64", linux],
    ["x86_64", { ...linux, darwinArm64: multiPlatform.darwinArm64 }],
    ["arm64", { ...linux, darwinX64: multiPlatform.darwinX64 }],
  ] as const)(
    "rejects unbundled Darwin %s before calling curl", async (machine, archives) => {
      await program("uname", `if [ "$1" = -s ]; then echo Darwin; else echo ${machine}; fi`);
      await program("curl", 'touch "$HOME/request"; exit 2');
      const result = run(buildUpOneLiner(ticket, archives));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Unsupported or unbundled macOS target: Darwin/${machine}`);
      expect(await readdir(dir)).not.toContain("request");
    },
  );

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
