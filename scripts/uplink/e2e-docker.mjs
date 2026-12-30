#!/usr/bin/env node
// RFC 0002 §5. Run from a logged-in Mac with Docker and an unlocked Keychain.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { x25519 } from "@noble/curves/ed25519.js";
import { buildUplink, createManifest, manifestName, outputDir, readOutput } from "./build-uplink.mjs";

// Use the desktop code itself, including its TS parameter properties and extensionless imports.
// Like tar in build-uplink.mjs, jiti is supplied by app-builder-lib.
const require = createRequire(import.meta.url);
const { createJiti } = createRequire(require.resolve("app-builder-lib"))("jiti");
const ts = createJiti(import.meta.url, { fsCache: false, tryNative: false });
const { buildUpOneLiner, ensureUpSshKey, verifyUpAttestationMac } = ts("../../src/main/hosts/pending-up-tickets.ts");
const { syntheticAddress, writeVerifiedKnownHosts } = ts("../../src/main/hosts/known-hosts-writer.ts");
const { HostUplinkStore } = ts("../../src/main/hosts/host-uplink-store.ts");
const { PinnedTLSAgent } = ts("../../src/main/mobile/relay/pinned-tls-agent.ts");

const root = resolve(import.meta.dirname, "../..");
const runtime = join(root, "build/runtime");
const capabilities = ["artifacts_v1", "by_token_v1", "reattest_v1"];
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const buildHelper = "cargo build --locked -p elo-uplink";
const interrupt = new AbortController();
const usage = `node scripts/uplink/e2e-docker.mjs [--dry-run] [--skip-build] [--keep-on-fail] [--uplink PATH]

Requires macOS, Docker, npm ci, an unlocked Keychain and the native helper (${buildHelper}).
  --uplink PATH   Override build/runtime/bin or target/{release,debug}/elo-uplink
  --skip-build    Require existing Linux archives in build/runtime or out/uplink
  --keep-on-fail  Retain Docker resources and private test directory on failure
                  (the desktop daemon and temporary Keychain entry are always removed)
  --dry-run       Print the plan without running commands, building or writing files`;

export function parseCli(args) {
  const { values } = parseArgs({ args, options: {
    help: { type: "boolean", short: "h" }, uplink: { type: "string" },
    "skip-build": { type: "boolean" }, "keep-on-fail": { type: "boolean" }, "dry-run": { type: "boolean" },
  } });
  if (values.uplink === "") throw new Error("--uplink requires a path");
  return { help: !!values.help, uplink: values.uplink, skipBuild: !!values["skip-build"],
    keepOnFail: !!values["keep-on-fail"], dryRun: !!values["dry-run"] };
}

// Never include stdin (tickets, keys) or the command line in a diagnostic.
function run(file, args, { input, timeout = 45_000, quiet = false, env, cleanup = false } = {}) {
  if (!cleanup) interrupt.signal.throwIfAborted();
  const result = spawnSync(file, args, { input, timeout, env, encoding: "utf8", killSignal: "SIGKILL" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${file} ${args[0]} failed (${result.signal ?? result.status})` +
      (quiet ? "" : " " + result.stderr.trim()));
  }
  return result.stdout.trim();
}

const docker = (args, options) => run("docker", args, options);

async function until(label, probe, timeout = 20_000) {
  const end = Date.now() + timeout;
  do {
    interrupt.signal.throwIfAborted();
    const value = await probe();
    if (value) return value;
    await delay(250);
  } while (Date.now() < end);
  throw new Error(`Timeout waiting for ${label}`);
}

function linuxArtifacts(dir, skipBuild) {
  let source = [runtime, outputDir].find((path) => existsSync(join(path, manifestName)));
  if (!source) {
    if (skipBuild) throw new Error(`Missing ${manifestName}. Run node scripts/uplink/build-uplink.mjs`);
    source = join(dir, "archives");
    buildUplink(source);
  }
  const manifest = JSON.parse(readOutput(source, manifestName));
  // Validate the full manifest, then select only Ubuntu's archives for the arch-keyed upload.
  assert.deepEqual(manifest, createManifest(source), "Invalid Linux archive or manifest");
  const linux = manifest.artifacts.filter((artifact) => artifact.platform === "linux");
  assert.deepEqual(linux.map(({ arch }) => arch).sort(), ["arm64", "x64"], "Expected both Linux Uplink architectures");
  return linux.map((artifact) => ({ ...artifact, bytes: readOutput(source, artifact.file) }));
}

// As in uplink-bootstrap.ts, authenticate the exact leaf before sending any HTTP data.
function relayApi(origin, fingerprint) {
  return async (method, path, token, body) => {
    const binary = Buffer.isBuffer(body);
    const data = binary ? body : body && Buffer.from(JSON.stringify(body));
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (data) {
      headers["Content-Type"] = binary ? "application/octet-stream" : "application/json";
      headers["Content-Length"] = data.length;
    }
    const agent = new PinnedTLSAgent(fingerprint);
    const { status, text } = await new Promise((resolve, reject) => {
      const req = request(origin + path, {
        agent, method, headers,
        signal: AbortSignal.any([interrupt.signal, AbortSignal.timeout(binary ? 120_000 : 12_000)]),
      }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
        res.on("error", reject).on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject).end(data);
    }).finally(() => agent.destroy());
    if (method === "HEAD" && status === 404) return false;
    assert.equal(status, method === "DELETE" ? 204 : 200, `${method} ${path} returned HTTP ${status}`);
    return text ? JSON.parse(text) : true;
  };
}

const relayStart = `set -eu
umask 077
cd /var/lib/moshi-relay
cat >/tmp/config.yaml <<'EOF'
listen_addr: "0.0.0.0:8443"
tls:
  mode: self-signed
  public_ips: ["127.0.0.1"]
  cert_dir: /var/lib/moshi-relay/tls
uplink:
  enabled: true
  sqlite_path: /var/lib/moshi-relay/relay.db
  instance_meta_path: /var/lib/moshi-relay/instance.meta
EOF
moshi-relay init-space --config /tmp/config.yaml --name e2e >/tmp/space.json
exec moshi-relay --config /tmp/config.yaml`;

// up can retry a 409 with a new identity. Observe every actual register response.
// This TLS frontend shares the relay's network namespace and ephemeral leaf. Record
// only upstream status codes, never headers, request bodies or WS query strings.
const observeRegistrations = `cat >/tmp/nginx.conf <<'EOF'
events {}
http {
  log_format registration '$upstream_status';
  access_log off;
  map $http_upgrade $connection_upgrade { default upgrade; '' close; }
  server {
    listen 9443 ssl;
    ssl_certificate /var/lib/moshi-relay/tls/relay-cert.pem;
    ssl_certificate_key /var/lib/moshi-relay/tls/relay-key.pem;
    ssl_protocols TLSv1.3;
    proxy_ssl_protocols TLSv1.3;
    location = /api/v2/hosts/register {
      access_log /tmp/register.log registration;
      proxy_pass https://127.0.0.1:8443;
    }
    location / {
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $connection_upgrade;
      proxy_pass https://127.0.0.1:8443;
    }
  }
}
EOF
exec nginx -c /tmp/nginx.conf -g 'daemon off;'`;

function container(resources, name, args) {
  // docker run can leave a stopped container even if start fails.
  resources.containers.unshift(name);
  docker(["run", "-d", "--name", name, ...args], { timeout: 180_000 });
}

async function startRelay(resources, image) {
  const { network, relay, observer } = resources;
  container(resources, relay, ["--network", network, "--network-alias", "relay",
    "-p", "127.0.0.1::8443", "--entrypoint", "sh", image, "-ec", relayStart]);
  const origin = "https://" + docker(["port", relay, "8443/tcp"]);
  const read = (path) => docker(["exec", relay, "cat", path]);
  await until("relay certificate", () => {
    if (docker(["inspect", "-f", "{{.State.Running}}", relay]) !== "true") {
      throw new Error(`Relay exited during startup. Use --keep-on-fail and docker logs ${relay}`);
    }
    return docker(["exec", relay, "sh", "-c", "test ! -s /var/lib/moshi-relay/tls/fingerprint.txt || echo ready"]);
  });
  const fingerprint = read("/var/lib/moshi-relay/tls/fingerprint.txt");
  const api = relayApi(origin, fingerprint);
  const health = await api("GET", "/healthz");
  assert.equal(health.ok, true);
  assert.equal(health.uplink_v, 2);
  for (const capability of capabilities) assert.ok(health.capabilities.includes(capability), `Missing ${capability}`);
  container(resources, observer, ["--network", "container:" + relay, "--volumes-from", relay + ":ro",
    "--entrypoint", "sh", "nginx:alpine", "-ec", observeRegistrations]);
  const { space_id, space_key } = JSON.parse(read("/tmp/space.json"));
  docker(["exec", relay, "rm", "/tmp/space.json"]);
  const { publicKey, secretKey } = x25519.keygen();
  const clientPub = Buffer.from(publicKey).toString("base64");
  const enrolled = await api("POST", "/api/v2/clients/enroll", space_key, { space_id, noise_pub_key: clientPub });
  assert.equal(enrolled.space_id, space_id);
  assert.match(enrolled.client_id, /^[a-f0-9]{32}$/u);
  assert.ok(/^[a-f0-9]{64}$/u.test(enrolled.client_token), "Invalid client token");
  return {
    space: { spaceId: space_id, clientId: enrolled.client_id, relayUrl: origin, fingerprint,
      enabled: true, bypassSystemProxy: true },
    clientPub, credential: { client_private: Buffer.from(secretKey).toString("base64"),
      client_token: enrolled.client_token, relay_url: origin },
    call: (method, path, body) => api(method, "/api/v2/" + path, enrolled.client_token, body),
  };
}

async function upload(call, artifacts) {
  const hashes = {};
  for (const { arch, archiveSha256, bytes } of artifacts) {
    const path = "artifacts/" + archiveSha256;
    if (!await call("HEAD", path)) await call("PUT", path, bytes);
    assert.equal(await call("HEAD", path), true);
    hashes[arch] = archiveSha256;
  }
  return hashes;
}

const hostDockerfile = `FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    openssh-server ca-certificates curl python3-minimal tar gzip coreutils \
    && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
    && useradd -m -s /bin/sh e2e && passwd -d e2e && mkdir -p /run/sshd
`;

// The real up process detaches serve with setsid(). As PID 1, collect waitpid
// results for adopted children so DELETE tests the very same serve, not a restart.
const init = `import os, subprocess
assert os.getpid() == 1
subprocess.run(["ssh-keygen", "-A"], check=True)
sshd = subprocess.Popen(["/usr/sbin/sshd", "-D", "-e", "-f", "/dev/null",
    "-o", "ListenAddress=127.0.0.1", "-o", "PidFile=/run/sshd.pid", "-o", "AuthenticationMethods=publickey",
    "-o", "PermitRootLogin=no", "-o", "PasswordAuthentication=no"])
while True:
    pid, status = os.wait()
    if pid == sshd.pid:
        raise SystemExit("sshd exited")
    with open(f"/run/exit-{pid}.tmp", "w") as f:
        f.write(str(os.waitstatus_to_exitcode(status)))
    os.rename(f.name, f"/run/exit-{pid}")
`;

const installed = "/home/e2e/.moshi/uplink/current/elo-uplink";
// Docker DNS reaches the observer on the same relay. The desktop uses Docker's
// random loopback port. Both origins present the one out-of-band fingerprint.
const remoteUrl = "https://relay:9443";

async function startHost(resources, image) {
  const { network, host } = resources;
  container(resources, host, ["--init=false", "--network", network,
    "-e", "NO_PROXY=*", "-e", "no_proxy=*", image, "python3", "-c", init]);
  const remote = (args, input) => docker(["exec", "-i", "-u", "e2e", "-w", "/home/e2e",
    "-e", "HOME=/home/e2e", "-e", "LC_ALL=C", host, ...args], { input, timeout: 150_000 });
  assert.notEqual(remote(["id", "-u"]), "0");
  await until("loopback sshd", () => remote(["sh", "-c", "test ! -s /run/sshd.pid || echo ready"]));
  await until("registration observer", () => docker(["exec", resources.observer,
    "sh", "-c", "test ! -f /tmp/register.log || echo ready"]));
  return remote;
}

export function verifyDiscovery(ticket, { host, meta }) {
  const tokenHash = sha256(ticket.join_token);
  assert.equal(meta.attest_token_hash, tokenHash, "Wrong discovery ticket");
  assert.ok(verifyUpAttestationMac(ticket.attest_secret, {
    spaceId: ticket.space_id, tokenHash, noisePubKey: host.noise_pub_key,
    initialClientPub: ticket.initial_client_pub, initialSshPub: ticket.initial_ssh_pub,
    sshUser: meta.ssh_user, sshLoopbackPort: meta.ssh_loopback_port, sshHostKeys: meta.ssh_host_keys,
  }, meta.attest_mac), "Invalid raw-byte attest_mac");
}

async function joinHost({ call, clientPub, space }, publicKey, remote, hashes) {
  const { space_id, join_token } = await call("POST", "join-tokens");
  assert.equal(space_id, space.spaceId);
  assert.ok(/^[a-f0-9]{64}$/u.test(join_token), "Invalid join token");
  const ticket = { v: 1, space_id, relay_url: remoteUrl, join_token, attest_secret: randomBytes(32).toString("base64url"),
    initial_client_pub: clientPub, initial_ssh_pub: publicKey, fingerprint: space.fingerprint, auto_ssh_key: true };
  // Keep the installer, including its encoded ticket, out of docker exec argv and logs.
  const output = hashes
    ? remote(["sh", "-s"], buildUpOneLiner(ticket, hashes) + "\n")
    : remote([installed, "up", "--stdin"], JSON.stringify(ticket));
  const lines = output.split("\n");
  if (hashes) assert.ok(lines.includes("a: OK"), "Missing sha256sum verification");
  const up = JSON.parse(lines.find((line) => line.startsWith("{")));
  assert.equal(up.space_id, space_id);
  assert.equal(up.processState, "running");
  const hash = sha256(join_token);
  const result = await until("active by-token host", async () => {
    const found = await call("GET", "hosts/by-token/" + hash);
    return found.found && found.host.online && found.host.status === "active" && found;
  });
  verifyDiscovery(ticket, result);
  const { host, meta } = result;
  assert.equal(host.host_id, up.host_id);
  assert.equal(host.noise_pub_key, up.host_pub);
  assert.ok(!host.identity_conflict);
  assert.equal(meta.ssh_user, "e2e");
  assert.equal(meta.ssh_loopback_port, 22);
  assert.equal(meta.auto_ssh_key_applied, true);
  const status = JSON.parse(remote([installed, "service", "status"]));
  assert.equal(status.running, true);
  assert.equal(status.process.state, "online");
  assert.equal(status.process.host_id, host.host_id);
  assert.ok(Number.isInteger(status.process.pid) && status.process.pid > 1);
  return { host, meta, hash, pid: status.process.pid };
}

function rpc(socket, method, params) {
  return new Promise((resolve, reject) => {
    const stream = connect(socket);
    let line = "";
    stream.setTimeout(5000, () => stream.destroy(new Error(`IPC timeout for ${method}`)));
    stream.on("error", reject).on("end", () => reject(new Error("Unexpected IPC EOF")));
    stream.on("connect", () => stream.write(JSON.stringify({ method, params }) + "\n"));
    stream.setEncoding("utf8").on("data", (chunk) => {
      line += chunk;
      if (!line.includes("\n")) return;
      stream.destroy();
      try {
        const reply = JSON.parse(line);
        if (!reply.ok) throw new Error(`${method} failed: ${reply.error}`);
        resolve(reply.result);
      } catch (error) { reject(error); }
    });
  });
}

async function checkSsh({ dir, network: profile }, binary, { credential, space }, key, { host, meta }) {
  const uplinkHostId = host.host_id;
  const boundTarget = { address: syntheticAddress(uplinkHostId), username: meta.ssh_user, sshPort: meta.ssh_loopback_port };
  const knownHostsPath = join(dir, "known_hosts");
  await writeVerifiedKnownHosts({ ...boundTarget, uplinkHostId, knownHostsPath }, meta.ssh_host_keys);
  const store = new HostUplinkStore(dir);
  await store.saveSpace(space);
  const binding = await store.saveBinding({
    bindingId: randomUUID(), bindingRevision: 0, localHostId: randomUUID(), boundTarget,
    spaceId: space.spaceId, relayUrl: space.relayUrl, fingerprint: space.fingerprint,
    uplinkHostId, noisePubKey: host.noise_pub_key, sshLoopbackPort: boundTarget.sshPort,
    routePolicy: "uplink-only", enrolledAt: new Date().toISOString(),
  });

  // ProfileKeychain is macOS-only. Write the disposable account with the exact
  // same `security -i` shape Electron's KeychainService uses (no `-A` weakening,
  // secret via hex stdin so it never appears in ps), and delete it in finally.
  const account = [profile, space.spaceId, space.clientId].join(":");
  const selector = ["-s", "elo-uplink", "-a", account];
  const socket = join(dir, "desktop.sock");
  const hex = Buffer.from(JSON.stringify(credential)).toString("hex");
  let daemon;
  try {
    run("/usr/bin/security", ["-i"], { quiet: true,
      input: `add-generic-password -U ${selector.join(" ")} -X ${hex}\n` });
    run("/usr/bin/security", ["find-generic-password", ...selector]);
    daemon = spawn(binary, ["daemon", "--profile", profile, "--config-dir", dir, "--socket", socket],
      { stdio: ["ignore", "ignore", "inherit"] });
    let failed;
    daemon.on("error", (error) => { failed = error; });
    const { localHostId, bindingRevision } = binding;
    await until("desktop events and host presence", async () => {
      if (failed) throw failed;
      assert.ok(daemon.exitCode === null && !daemon.signalCode, "Desktop helper exited");
      if (!existsSync(socket)) return false;
      const status = await rpc(socket, "host_status", { localHostId });
      if (status.lastError) throw new Error("Desktop helper: " + status.lastError);
      return status.relayHostOnline && status.credentialState === "ready";
    });
    const lease = await rpc(socket, "resolve_uplink_lease", { localHostId, bindingRevision });
    assert.equal(lease.route, "uplink");
    assert.match(lease.sshPrefixArgs[1], /^ProxyCommand=.* proxy --socket /u);
    assert.ok(lease.sshPrefixArgs.includes("StrictHostKeyChecking=yes"));
    for (const pty of [false, true]) {
      const output = run("/usr/bin/ssh", ["-F", "/dev/null", ...lease.sshPrefixArgs, pty ? "-tt" : "-T",
        "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UserKnownHostsFile=" + knownHostsPath,
        "-i", key.privateKeyPath, "-p", String(boundTarget.sshPort), "-l", boundTarget.username,
        "--", boundTarget.address, pty ? "test -t 0 && test -t 1 && echo ELO_15A_E2E_OK" : "echo ELO_15A_E2E_OK"],
      { env: { ...process.env, ...lease.sshEnvOverrides } });
      assert.equal(output, "ELO_15A_E2E_OK");
    }
  } finally {
    if (daemon?.pid && daemon.exitCode === null && !daemon.signalCode) {
      const stopped = new Promise((resolve) => daemon.once("exit", resolve));
      daemon.kill();
      await stopped;
    }
    const deleted = spawnSync("/usr/bin/security", ["delete-generic-password", ...selector], { timeout: 10_000 });
    // errSecItemNotFound (44) also covers a failed add above.
    if (deleted.status !== 0 && deleted.status !== 44) {
      throw new Error(`Cannot remove temporary Keychain entry. Run security delete-generic-password ${selector.join(" ")}`);
    }
  }
}

async function revoke(call, remote, { host, pid }) {
  await call("DELETE", "hosts/" + host.host_id);
  const exit = await until("serve exit", () => remote(["sh", "-c", `cat /run/exit-${pid} 2>/dev/null || true`]));
  assert.equal(exit, "78", "Wrong serve exit code");
  const status = JSON.parse(remote([installed, "service", "status"]));
  assert.equal(status.running, false);
  assert.equal(status.last_status.pid, pid);
  assert.equal(status.last_status.host_id, host.host_id);
  assert.match(status.last_status.state, /revoked/u);
}

function helperPath(override) {
  const paths = override ? [resolve(override)] : [join(runtime, "bin/elo-uplink"),
    join(root, "target/release/elo-uplink"), join(root, "target/debug/elo-uplink")];
  const binary = paths.find((path) => existsSync(path));
  if (!binary) throw new Error(`Missing macOS elo-uplink. Run ${buildHelper} or pass --uplink PATH`);
  assert.match(run(binary, ["--version"]), /^elo-uplink \d+\./u);
  return realpathSync(binary);
}

function cleanup({ dir, network, containers, createdNetwork }) {
  const errors = [];
  // Some resources may never have been created. Always attempt all removals,
  // including the relay image's anonymous /var/lib/moshi-relay volume.
  const removals = containers.map((name) => ["rm", "-fv", name]);
  if (createdNetwork) removals.push(["network", "rm", network]);
  for (const args of removals) {
    try { docker(args, { cleanup: true }); }
    catch (error) {
      if (!/No such container|network .* not found|No such network/iu.test(error.message)) {
        errors.push(`docker ${args.join(" ")} failed: ${error.message}`);
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
  if (errors.length) throw new Error(errors.join("\n"));
}

export async function main(args) {
  const options = parseCli(args);
  if (options.help) return usage;
  if (options.dryRun) return [
    "Dry run (no changes)",
    `Verify build/runtime or out/uplink/${manifestName}` +
      (options.skipBuild ? " (required)" : ", run build-uplink.mjs if missing"),
    `Self-signed moshi-relay /healthz (${capabilities.join(", ")}) and client enrollment`,
    "HEAD/PUT x64 + arm64, non-root Ubuntu sshd, sha256sum, elo-uplink up --stdin",
    "GET hosts/by-token, verify attest_mac, write isolated known_hosts",
    "macOS Keychain, daemon/proxy, Noise IK SSH exec + PTY (ELO_15A_E2E_OK)",
    "New join token, same active host, register HTTP 200 twice, DELETE and assert serve exit 78",
    options.keepOnFail ? "Keep containers, network and private directory on failure" : "Clean up on success or failure",
  ].join("\n");

  if (process.platform !== "darwin") throw new Error("The real desktop daemon requires macOS Keychain");
  const binary = helperPath(options.uplink);
  docker(["version", "--format", "{{.Server.Version}}"]);
  const network = "elo-e2e-" + randomBytes(6).toString("hex");
  const dir = mkdtempSync("/private/tmp/elo-e2e-"); // short, private Unix socket path
  const names = { dir, network, host: network + "-host", observer: network + "-access", relay: network + "-relay",
    containers: [], createdNetwork: false };
  let passed = false;
  try {
    console.log("Checking both Linux archives and building relay and Ubuntu images...");
    const artifacts = linuxArtifacts(dir, options.skipBuild);
    const relayImage = docker(["build", "-q", join(root, "services/moshi-relay")], { timeout: 900_000 });
    const hostImage = docker(["build", "-q", "-"], { input: hostDockerfile, timeout: 900_000 });
    docker(["network", "create", network]);
    names.createdNetwork = true;
    console.log("Checking relay capabilities and enrolling a fresh X25519 client...");
    const client = await startRelay(names, relayImage);
    const hashes = await upload(client.call, artifacts);
    const key = await ensureUpSshKey(dir);
    console.log("Running the desktop one-liner as e2e and verifying the discovered SSH keys...");
    const remote = await startHost(names, hostImage);
    const first = await joinHost(client, key.publicKey, remote, hashes);
    const machine = remote(["uname", "-m"]);
    const arch = { x86_64: "x64", aarch64: "arm64", arm64: "arm64" }[machine];
    const artifact = artifacts.find((a) => a.arch === arch);
    assert.ok(artifact, `Unexpected host architecture ${machine}`);
    assert.equal(remote(["sha256sum", installed]).split(" ")[0], artifact.binarySha256);
    console.log("Checking passwordless SSH exec and PTY through the native Noise IK proxy...");
    await checkSsh(names, binary, client, key, first);
    console.log("ELO_15A_E2E_OK — re-attesting the active host with a fresh ticket...");
    const second = await joinHost(client, key.publicKey, remote);
    const statuses = docker(["exec", names.observer, "cat", "/tmp/register.log"]).split("\n");
    assert.deepEqual(statuses, ["200", "200"], "Unexpected /hosts/register responses");
    assert.notEqual(second.hash, first.hash);
    assert.equal(second.host.host_id, first.host.host_id);
    assert.equal(second.host.noise_pub_key, first.host.noise_pub_key);
    assert.equal(second.host.activated_at, first.host.activated_at);
    assert.equal((await client.call("GET", "hosts/by-token/" + first.hash)).found, false);
    const { hosts } = await client.call("GET", "hosts");
    assert.deepEqual(hosts.map((h) => h.host_id), [first.host.host_id]);
    console.log(`Registration HTTP 200 twice. Revoking serve PID ${second.pid}...`);
    await revoke(client.call, remote, second);
    passed = true;
    return "PASS — Phase 1.5A Docker E2E including revoked exit 78";
  } finally {
    if (passed || !options.keepOnFail) {
      try { cleanup(names); }
      catch (error) {
        if (passed) throw error;
        console.error("Cleanup also failed", error.message);
      }
    } else {
      console.error(`Kept private test data in ${dir} (includes SSH keys). Cleanup after debugging:
docker rm -fv ${names.host} ${names.observer} ${names.relay}
docker network rm ${network}
rm -rf ${dir}`);
    }
  }
}

if (import.meta.main) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => interrupt.abort(new Error(`Interrupted by ${signal}`)));
  }
  try { console.log(await main(process.argv.slice(2))); }
  catch (error) {
    console.error("Uplink E2E failed", error.message);
    process.exitCode = 1;
  }
}
