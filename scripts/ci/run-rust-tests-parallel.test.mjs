import assert from "node:assert/strict";
import { extractTestExecutables, parseArgs, runExecutablesInParallel } from "./run-rust-tests-parallel.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

test("parseArgs parses --jobs, --test-threads and forwards cargo args", () => {
  assert.deepEqual(parseArgs(["--workspace", "--lib"], 4), {
    jobs: 4,
    testThreads: 4,
    cargoArgs: ["--workspace", "--lib"],
  });
  assert.deepEqual(parseArgs(["--jobs", "3", "--test-threads=2", "-p", "moshi-daemon"], 8), {
    jobs: 3,
    testThreads: 2,
    cargoArgs: ["-p", "moshi-daemon"],
  });
  assert.deepEqual(parseArgs(["--", "--jobs", "2", "--workspace"], 4), {
    jobs: 4,
    testThreads: 4,
    cargoArgs: ["--jobs", "2", "--workspace"],
  });
  assert.throws(() => parseArgs(["--jobs", "0"]), /positive integer/);
  assert.throws(() => parseArgs(["--test-threads=abc"]), /Invalid --test-threads/);
});

test("extractTestExecutables filters, deduplicates and schedules heaviest binaries first", () => {
  const jsonLines = [
    JSON.stringify({ reason: "build-script-executed" }),
    JSON.stringify({
      reason: "compiler-artifact",
      package_id: "path+file:///repo/crates/elo-cli#0.1.0",
      manifest_path: "/repo/crates/elo-cli/Cargo.toml",
      profile: { test: false },
      target: { name: "elo", kind: ["bin"] },
      executable: "/repo/target/debug/elo",
    }),
    JSON.stringify({
      reason: "compiler-artifact",
      package_id: "path+file:///repo/crates/elo-cli#0.1.0",
      manifest_path: "/repo/crates/elo-cli/Cargo.toml",
      profile: { test: true },
      target: { name: "elo_cli", kind: ["lib"] },
      executable: "/repo/target/debug/deps/elo_cli-111",
    }),
    JSON.stringify({
      reason: "compiler-artifact",
      package_id: "path+file:///repo/crates/moshi-daemon#0.1.0",
      manifest_path: "/repo/crates/moshi-daemon/Cargo.toml",
      profile: { test: true },
      target: { name: "daemon_v1", kind: ["test"] },
      executable: "/repo/target/debug/deps/daemon_v1-222",
    }),
    JSON.stringify({
      reason: "compiler-artifact",
      package_id: "path+file:///repo/crates/moshi-daemon#0.1.0",
      manifest_path: "/repo/crates/moshi-daemon/Cargo.toml",
      profile: { test: true },
      target: { name: "daemon_v1", kind: ["test"] },
      executable: "/repo/target/debug/deps/daemon_v1-222",
    }),
    JSON.stringify({
      reason: "compiler-artifact",
      package_id: "path+file:///repo/crates/elo-uplink#0.1.0",
      manifest_path: "/repo/crates/elo-uplink/Cargo.toml",
      profile: { test: true },
      target: { name: "cli", kind: ["test"] },
      executable: "/repo/target/debug/deps/cli-333",
    }),
  ].join("\n");

  const executables = extractTestExecutables(jsonLines);
  assert.deepEqual(
    executables.map((item) => [item.label, item.manifestDir]),
    [
      ["moshi-daemon::daemon_v1", "/repo/crates/moshi-daemon"],
      ["elo-uplink::cli", "/repo/crates/elo-uplink"],
      ["elo-cli::elo_cli", "/repo/crates/elo-cli"],
    ],
  );
});

test("runExecutablesInParallel runs concurrently and reports failures without aborting peers", async () => {
  const items = [
    { executable: "/bin/a", label: "a::one", manifestDir: "/a" },
    { executable: "/bin/b", label: "b::two", manifestDir: "/b" },
    { executable: "/bin/c", label: "c::three", manifestDir: "/c" },
  ];
  let active = 0;
  let peak = 0;
  const result = await runExecutablesInParallel(items, {
    jobs: 2,
    testThreads: 2,
    runner: async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 25));
      active -= 1;
      if (item.label === "b::two") {
        return { code: 101, signal: null, output: "failed assertion", durationMs: 25 };
      }
      return {
        code: 0,
        signal: null,
        output: "test result: ok. 4 passed; 0 failed; 0 ignored",
        durationMs: 25,
      };
    },
  });
  assert.equal(peak, 2);
  assert.equal(result.total, 3);
  assert.equal(result.totalPassed, 8);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].item.label, "b::two");
  await assert.rejects(() => runExecutablesInParallel([], { jobs: 2, testThreads: 2 }), /No compiled Rust test/);
});
