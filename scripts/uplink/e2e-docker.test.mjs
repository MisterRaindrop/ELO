import assert from "node:assert/strict";
import { main, parseCli, verifyDiscovery } from "./e2e-docker.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

test("E2E flags are opt-in and reject misspelled or incomplete options", () => {
  assert.deepEqual(parseCli([]), { dryRun: false, skipBuild: false, keepOnFail: false, help: false, uplink: undefined });
  assert.deepEqual(parseCli(["--keep-on-fail", "--skip-build", "--uplink", "/tmp/helper", "--dry-run"]),
    { dryRun: true, skipBuild: true, keepOnFail: true, help: false, uplink: "/tmp/helper" });
  for (const args of [["--skip"], ["--uplink"], ["extra"]]) assert.throws(() => parseCli(args));
});

test("discovery matches the Rust up/unit.rs and desktop raw-byte HMAC vectors", () => {
  const key = (n) => "ssh-ed25519 " + Buffer.concat([
    Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, n),
  ]).toString("base64");
  for (const [initial_ssh_pub, attest_mac] of [
    [key(1) + " 测试🦊", "e396fcf337f21f6581454b79f2ff4082c7cac1eed5d114a09e1462d5b986f2a2"],
    [undefined, "c989d23ae9ca9a4ba24b97e63d462df4ba9758d3fd4492177e32f40a96c3aa8d"],
  ]) {
    const ticket = { space_id: "spc_123", join_token: "a1".repeat(32), initial_ssh_pub,
      initial_client_pub: Buffer.alloc(32, 252).toString("base64"),
      attest_secret: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64url") };
    const host = { noise_pub_key: Buffer.alloc(32, 251).toString("base64") };
    const meta = { ssh_user: "用户", ssh_loopback_port: 0x1234, ssh_host_keys: [key(42), key(13)], attest_mac,
      attest_token_hash: "3490f80401886d12f3861ec190f5c16419b26345497a92bc4530e22f5d8b4295" };
    verifyDiscovery(ticket, { host, meta });
    assert.throws(() => verifyDiscovery(ticket, { host, meta: { ...meta, ssh_user: "other" } }), /attest_mac/u);
    assert.throws(() => verifyDiscovery({ ...ticket, join_token: "b".repeat(64) }, { host, meta }), /ticket/u);
  }
});

test("dry-run needs no desktop helper, archives, Docker or Keychain", async () => {
  const plan = await main(["--dry-run", "--uplink", "/missing/elo-uplink", "--skip-build", "--keep-on-fail"]);
  for (const step of ["required", "reattest_v1", "attest_mac", "Noise IK", "PTY", "exit 78", "Keep containers"]) {
    assert.ok(plan.includes(step));
  }
  assert.match(await main(["--dry-run"]), /build-uplink\.mjs if missing/u);
});
