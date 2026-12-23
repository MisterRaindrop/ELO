// Stage the bundled runtime or publish archives from a standalone release payload.
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { chmodSync, copyFileSync, createReadStream, createWriteStream, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { dirname, isAbsolute, join, relative, resolve, sep } = require("node:path");
const { pipeline } = require("node:stream/promises");
const { parseArgs } = require("node:util");
const { createGzip } = require("node:zlib");
const { linksOnlySystemLibraries, runsOnAppleSilicon } = require("./macho.cjs");

const LIVEKIT_VERSION = process.env.MOSHI_LIVEKIT_VERSION || "1.13.7";
const AGENT_FILES = ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "uv.lock"];
const QWEN_FILES = ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py",
  "sentence_buffer.py", "download_models.py", "requirements.txt"];
const LIVEKIT_CONFIG_FILE = "livekit.local.yaml";
// Keep the packaged loopback settings independent from the development credentials.
// The managed stack supplies credentials when it configures the running server.
const LIVEKIT_CONFIG = `port: 7880
bind_addresses:
  - 127.0.0.1

rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: false
  enable_loopback_candidate: true
  stun_servers: []

turn:
  enabled: false

room:
  auto_create: true

logging:
  level: info
  json: false
`;

const { values } = parseArgs({
  options: {
    platform: { type: "string", default: process.platform },
    arch: { type: "string", default: process.arch },
    "standalone-archive": { type: "boolean" },
    "verify-manifest": { type: "string" },
    archive: { type: "string" },
    "staged-dir": { type: "string" },
    out: { type: "string" },
    version: { type: "string" },
    "primary-url": { type: "string" },
    "mirror-url": { type: "string", multiple: true },
    "min-macos-version": { type: "string" },
    "sign-identity": { type: "string" },
    "notary-profile": { type: "string" },
    unsigned: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log(`Usage: node scripts/prepare-local-voice-runtime.cjs [--platform darwin|linux|win32] [--arch x64|arm64]
Set MOSHI_UV_BINARY and MOSHI_LIVEKIT_BINARY to the extracted executables.
On a native Apple Silicon Mac the default sources are uv and livekit-server on PATH.
Set MOSHI_UV_LICENSE_DIR and MOSHI_LIVEKIT_LICENSE_DIR when the licenses are stored separately.
Cross-target staging requires MOSHI_UV_VERSION, MOSHI_LIVEKIT_VERSION and both *_SHA256 pins.
Native staging verifies the binaries' versions and accepts optional input binary *_SHA256 pins.

Standalone release:
  --standalone-archive --version <version> --primary-url <https-url> --mirror-url <https-url>
  [--staged-dir <directory>] [--out <new-directory>] [--min-macos-version <version>]
  [--sign-identity <Developer ID Application>] --notary-profile <keychain-profile>
  Use --unsigned for local fixtures. macOS release mode requires notarization and accepts
  pre-signed binaries when --sign-identity is omitted. Embed manifest.json in the signed App.

Verify archive size and mandatory SHA-256 against a trusted manifest:
  --verify-manifest <manifest.json> [--archive <file.tar.gz>]`);
  process.exit(0);
}

const { platform, arch } = values;
const nativeTarget = platform === process.platform && arch === process.arch;
const macTarget = platform === "darwin";
const supportedTarget = macTarget
  ? arch === "arm64" && process.platform === "darwin"
  : ["linux", "win32"].includes(platform) && ["x64", "arm64"].includes(arch);
const extension = platform === "win32" ? ".exe" : "";
const root = join(__dirname, "..");
const runtimeRoot = join(root, "build", "runtime");
const runtime = macTarget ? runtimeRoot : join(runtimeRoot, `${platform}-${arch}`);

function locate(envName, command) {
  const given = process.env[envName];
  if (given) return realpathSync(given);
  if (!macTarget || !nativeTarget) {
    throw new Error(`Set ${envName} to the extracted ${platform}-${arch} ${command}${extension} executable.`);
  }
  try {
    return realpathSync(execFileSync("which", [command], { encoding: "utf8" }).trim());
  } catch (error) {
    throw new Error(`Could not find ${command} on PATH. Set ${envName} to the executable.`, { cause: error });
  }
}

function matchesTarget(source, binary) {
  if (macTarget) return runsOnAppleSilicon(source);
  if (platform === "linux") {
    return binary.length >= 64 && binary.readUInt32LE(0) === 0x464c457f
      && binary[4] === 2 && binary[5] === 1
      && binary.readUInt16LE(18) === (arch === "arm64" ? 183 : 62);
  }
  if (binary.length < 64 || binary.readUInt16LE(0) !== 0x5a4d) return false;
  const pe = binary.readUInt32LE(60);
  return pe >= 64 && pe + 26 <= binary.length && binary.readUInt32LE(pe) === 0x00004550
    && binary.readUInt16LE(pe + 4) === (arch === "arm64" ? 0xaa64 : 0x8664)
    && binary.readUInt16LE(pe + 24) === 0x20b;
}

function readBinary(name, { binaryEnv, versionPattern, expectedVersion, versionEnv, shaEnv, licenseEnv }) {
  const source = locate(binaryEnv, name);
  const binary = readFileSync(source);
  if (!matchesTarget(source, binary)) {
    throw new Error(`${source} is not a ${platform}-${arch} executable. Set ${binaryEnv} to the target binary.`);
  }
  if (macTarget) {
    const linked = execFileSync("otool", ["-L", source], { encoding: "utf8" });
    if (!linksOnlySystemLibraries(linked)) throw new Error(`${source} links libraries a fresh Mac doesn't have:\n${linked}`);
  }
  const sha256 = createHash("sha256").update(binary).digest("hex");
  if (process.env[shaEnv] && sha256 !== process.env[shaEnv].toLowerCase()) {
    throw new Error(`${name} SHA-256 mismatch for ${shaEnv}: got ${sha256}.`);
  }
  const versionOutput = nativeTarget
    ? execFileSync(source, ["--version"], { encoding: "utf8", timeout: 30_000, windowsHide: true }).trim()
    : undefined;
  const version = nativeTarget ? versionOutput.match(versionPattern)?.[1] : expectedVersion;
  if (!version || (expectedVersion && version !== expectedVersion)) {
    throw new Error(`${name} reports "${versionOutput}". Expected ${expectedVersion || "a version number"} (set ${versionEnv} to change the pin).`);
  }
  const licenseDir = process.env[licenseEnv] || (macTarget ? dirname(dirname(source)) : dirname(source));
  const licenseFiles = readdirSync(licenseDir).filter((file) => /^(LICENSE|NOTICE|COPYING)/iu.test(file));
  if (!licenseFiles.some((file) => /^(LICENSE|COPYING)/iu.test(file))) {
    throw new Error(`No LICENSE file in ${licenseDir}. Set ${licenseEnv} to its location.`);
  }
  return { name, source, binary, licenseDir, licenseFiles, metadata: { version, versionOutput, sha256 } };
}

function bundleBinary(runtime, { name, source, binary, licenseDir, licenseFiles, metadata }) {
  const destination = join(runtime, name + extension);
  writeFileSync(destination, binary);
  if (platform !== "win32") chmodSync(destination, 0o755);
  const licenses = join(runtime, "licenses", name);
  rmSync(licenses, { recursive: true, force: true });
  mkdirSync(licenses, { recursive: true });
  for (const file of licenseFiles) copyFileSync(join(licenseDir, file), join(licenses, file));
  console.log(`Bundled ${name} ${metadata.version} from ${source} (${metadata.sha256})`);
}

function stageRuntime(runtime, includeQwen) {
  if (!nativeTarget) {
    const required = ["MOSHI_UV_VERSION", "MOSHI_LIVEKIT_VERSION", "MOSHI_UV_SHA256", "MOSHI_LIVEKIT_SHA256"];
    const missing = required.filter((name) => !process.env[name]);
    if (missing.length) throw new Error(`Cross-target staging requires ${missing.join(", ")}.`);
  }
  const uv = readBinary("uv", {
    binaryEnv: "MOSHI_UV_BINARY",
    versionPattern: /^uv (\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/u,
    expectedVersion: process.env.MOSHI_UV_VERSION,
    versionEnv: "MOSHI_UV_VERSION",
    shaEnv: "MOSHI_UV_SHA256",
    licenseEnv: "MOSHI_UV_LICENSE_DIR",
  });

  const livekitServer = readBinary("livekit-server", {
    binaryEnv: "MOSHI_LIVEKIT_BINARY",
    versionPattern: /^livekit-server version (\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/u,
    expectedVersion: LIVEKIT_VERSION,
    versionEnv: "MOSHI_LIVEKIT_VERSION",
    shaEnv: "MOSHI_LIVEKIT_SHA256",
    licenseEnv: "MOSHI_LIVEKIT_LICENSE_DIR",
  });

  mkdirSync(runtime, { recursive: true });
  bundleBinary(runtime, uv);
  bundleBinary(runtime, livekitServer);

  const agent = join(runtime, "livekit-voice");
  rmSync(agent, { recursive: true, force: true });
  mkdirSync(agent, { recursive: true });
  for (const file of AGENT_FILES) copyFileSync(join(root, "services", "livekit-voice", file), join(agent, file));
  writeFileSync(join(agent, LIVEKIT_CONFIG_FILE), LIVEKIT_CONFIG);

  const manifest = `${JSON.stringify({
    platform,
    arch,
    uv: uv.metadata,
    livekitServer: livekitServer.metadata,
    agentFiles: [...AGENT_FILES, LIVEKIT_CONFIG_FILE],
  }, null, 2)}\n`;
  writeFileSync(join(runtime, "manifest.json"), manifest);
  // This directory already ships as an extraResource, including for voice-test builds.
  writeFileSync(join(agent, "runtime-manifest.json"), manifest);
  console.log("Bundled the LiveKit agent source and credential-free configuration");

  if (includeQwen) {
    const qwen = join(runtime, "qwen-voice");
    rmSync(qwen, { recursive: true, force: true });
    mkdirSync(qwen, { recursive: true });
    for (const file of QWEN_FILES) copyFileSync(join(root, "services", "qwen-voice", file), join(qwen, file));
  }

  const uvLockSha256 = sha256(readFileSync(join(agent, "uv.lock")));
  writeFileSync(join(runtime, "staging-manifest.json"), `${JSON.stringify({
    platform,
    arch,
    uv: uv.metadata,
    livekitServer: livekitServer.metadata,
    uvLockSha256,
  }, null, 2)}\n`);
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function standaloneSchemas() {
  const { z } = require("zod");
  const { VOICE_RUNTIME_PROTOCOL, voiceRuntimeManifestSchema } = require("../src/shared/voice-runtime-manifest.ts");
  const common = voiceRuntimeManifestSchema.extend({
    runtimeProtocol: z.literal(VOICE_RUNTIME_PROTOCOL),
    artifactFormat: z.literal("tar.gz"),
    sizeBytes: z.number().int().positive(),
  });
  const otherPlatforms = common.extend({
    platform: z.enum(["linux", "win32"]),
    arch: z.enum(["x64", "arm64"]),
  }).omit({ minMacOsVersion: true });
  const pins = { sha256: true, sizeBytes: true, uvLockSha256: true };
  return {
    manifest: z.union([common, otherPlatforms]),
    release: z.union([common.omit(pins), otherPlatforms.omit(pins)]),
    protocol: VOICE_RUNTIME_PROTOCOL,
  };
}

function archiveName({ version, platform, arch }) {
  return `moshi-local-voice-runtime-${version}-${platform}-${arch}.tar.gz`;
}

async function archivePins(path) {
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular archive file: ${path}`);
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of createReadStream(path)) {
    sizeBytes += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

function copyPayload(staged, payload, entry, directory = false) {
  const source = join(staged, entry);
  const destination = join(payload, entry);
  const info = lstatSync(source, { throwIfNoEntry: false });
  if (!info || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new Error(`Missing or unsafe staged voice runtime entry: ${entry}`);
  }
  if (directory) mkdirSync(destination);
  else {
    copyFileSync(source, destination);
    chmodSync(destination, entry === `uv${extension}` || entry === `livekit-server${extension}` ? 0o755 : 0o644);
  }
}

/** The installer accepts plain USTAR records. Normalize timestamps, ownership, modes and order. */
async function* tarPayload(payload, prefix = "") {
  for (const name of readdirSync(join(payload, prefix)).sort()) {
    const entry = `${prefix}${name}`;
    if (/[\\:\x00-\x1f\x7f]/u.test(entry) || Buffer.byteLength(entry) >= 100) throw new Error(`Invalid USTAR path: ${entry}`);
    const path = join(payload, entry);
    const info = lstatSync(path);
    const directory = info.isDirectory();
    const size = directory ? 0 : info.size;
    const header = Buffer.alloc(512);
    const octal = (value, offset, width) => {
      const digits = value.toString(8);
      if (digits.length >= width) throw new Error(`USTAR value out of range: ${entry}`);
      header.write(digits.padStart(width - 1, "0"), offset, width - 1, "ascii");
    };
    header.write(entry);
    octal(directory || entry === `uv${extension}` || entry === `livekit-server${extension}` ? 0o755 : 0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(size, 124, 12);
    octal(0, 136, 12);
    header.fill(32, 148, 156);
    header.write(directory ? "5" : "0", 156);
    header.write("ustar\0" + "00", 257);
    octal(header.reduce((total, byte) => total + byte, 0), 148, 7);
    yield header;
    if (directory) yield* tarPayload(payload, `${entry}/`);
    else {
      yield* createReadStream(path);
      yield Buffer.alloc((512 - size % 512) % 512);
    }
  }
  if (!prefix) yield Buffer.alloc(1024);
}

function signAndNotarize(payload, work, executables) {
  const identity = values["sign-identity"];
  const requirement = "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";
  const teams = new Set();
  for (const name of executables) {
    const path = join(payload, name);
    if (identity) execFileSync("/usr/bin/codesign", ["--force", "--sign", identity, "--options", "runtime", "--timestamp", path]);
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R", requirement, path]);
    const metadata = spawnSync("/usr/bin/codesign", ["--display", "--verbose=4", path], { encoding: "utf8" });
    const team = /^TeamIdentifier=([A-Z0-9]{10})$/mu.exec(metadata.stderr)?.[1];
    if (metadata.status !== 0 || !team || !/^CodeDirectory\b.*\bflags=0x[0-9a-f]+\([^)]*\bruntime\b/mu.test(metadata.stderr)) {
      throw new Error(`Expected a hardened Developer ID signature on ${name}`);
    }
    teams.add(team);
  }
  if (teams.size !== 1) throw new Error("Voice runtime executables must be signed by the same Developer ID team");
  // Apple accepts ZIP submissions. Archive the same signed payload as tar.gz for distribution.
  const zip = join(work, "notary.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--norsrc", payload, zip]);
  const result = execFileSync("/usr/bin/xcrun", ["notarytool", "submit", zip, "--keychain-profile", values["notary-profile"],
    "--wait", "--output-format", "json"], { encoding: "utf8" });
  const { status, id } = JSON.parse(result);
  if (status !== "Accepted") throw new Error(`Apple notarization ${id} returned ${status}`);
}

async function standaloneArchive() {
  if (!values.unsigned && macTarget && !values["notary-profile"]) throw new Error("macOS release mode requires --notary-profile");
  if ((values.unsigned || !macTarget) && (values["sign-identity"] || values["notary-profile"])) {
    throw new Error("Signing and notarization require macOS release mode");
  }
  const schemas = standaloneSchemas();
  const release = schemas.release.parse({
    version: values.version, platform, arch, runtimeProtocol: schemas.protocol, artifactFormat: "tar.gz",
    ...(macTarget && { minMacOsVersion: values["min-macos-version"] }),
    downloadUrls: { primary: values["primary-url"], mirrors: values["mirror-url"] },
  });
  const executables = [`uv${extension}`, `livekit-server${extension}`];
  const staged = values["staged-dir"] && realpathSync(values["staged-dir"]);
  const out = resolve(values.out ?? join(root, "out", "voice-runtime", `${release.version}-${platform}-${arch}`));
  if (lstatSync(out, { throwIfNoEntry: false })) throw new Error(`Standalone output already exists: ${out}`);
  mkdirSync(dirname(out), { recursive: true });
  const parent = realpathSync(dirname(out));
  const location = staged && relative(staged, parent);
  if (staged && !isAbsolute(location) && location.split(sep)[0] !== "..") throw new Error("Output must be outside the staged runtime");
  const work = mkdtempSync(join(parent, ".voice-runtime-"));
  try {
    const input = staged || join(work, "input");
    if (!staged) stageRuntime(input, true);
    const payload = join(work, "payload");
    const publish = join(work, "publish");
    mkdirSync(payload);
    mkdirSync(publish);
    for (const file of executables) copyPayload(input, payload, file);
    for (const [directory, files] of Object.entries({ "livekit-voice": [...AGENT_FILES, LIVEKIT_CONFIG_FILE], "qwen-voice": QWEN_FILES })) {
      copyPayload(input, payload, directory, true);
      for (const file of files) copyPayload(input, payload, `${directory}/${file}`);
    }
    copyPayload(input, payload, "licenses", true);
    for (const name of ["uv", "livekit-server"]) {
      const directory = `licenses/${name}`;
      copyPayload(input, payload, directory, true);
      const files = readdirSync(join(input, directory)).filter((file) => /^(LICENSE|NOTICE|COPYING)/iu.test(file));
      if (!files.some((file) => /^(LICENSE|COPYING)/iu.test(file))) throw new Error(`Missing staged license for ${name}`);
      for (const file of files) copyPayload(input, payload, `${directory}/${file}`);
    }
    const uvLockSha256 = sha256(readFileSync(join(payload, "livekit-voice", "uv.lock")));
    const stagingPath = join(input, "staging-manifest.json");
    if (lstatSync(stagingPath, { throwIfNoEntry: false })) {
      const metadata = JSON.parse(readFileSync(stagingPath, "utf8"));
      if (metadata.platform !== platform || metadata.arch !== arch || metadata.uvLockSha256 !== uvLockSha256) {
        throw new Error("Staging manifest target or uv.lock SHA-256 does not match the standalone payload");
      }
    }
    if (!values.unsigned) {
      for (const file of executables) {
        const path = join(payload, file);
        if (!matchesTarget(path, readFileSync(path))) throw new Error(`Invalid ${platform}-${arch} executable: ${file}`);
      }
      if (macTarget) signAndNotarize(payload, work, executables);
    }
    const filename = archiveName(release);
    const archive = join(publish, filename);
    await pipeline(tarPayload(payload), createGzip({ level: 9 }), createWriteStream(archive, { flags: "wx" }));
    const manifest = schemas.manifest.parse({ ...release, ...await archivePins(archive), uvLockSha256 });
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileSync(join(publish, "manifest.json"), json);
    writeFileSync(join(publish, "SHA256SUMS"), `${manifest.sha256}  ${filename}\n${sha256(json)}  manifest.json\n`);
    renameSync(publish, out);
    console.log(`${manifest.sha256}  ${join(out, filename)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const manifestPath = values["verify-manifest"];
  if (manifestPath) {
    if (values["standalone-archive"]) throw new Error("Choose either --standalone-archive or --verify-manifest");
    const { manifest: schema } = standaloneSchemas();
    const manifest = schema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    const archive = values.archive ?? join(dirname(manifestPath), archiveName(manifest));
    const pins = await archivePins(archive);
    if (pins.sizeBytes !== manifest.sizeBytes) throw new Error("Voice runtime package size mismatch");
    if (pins.sha256 !== manifest.sha256) throw new Error("Voice runtime package SHA-256 mismatch");
    console.log(`Verified ${archive} (${pins.sha256})`);
    return;
  }
  if (!supportedTarget) throw new Error(`Unsupported local voice runtime target: ${platform}-${arch}. macOS staging requires macOS and targets arm64.`);
  if (values["standalone-archive"]) await standaloneArchive();
  else stageRuntime(runtime, macTarget);
}

main().catch((error) => {
  console.error(`[voice-runtime] ${error.message}`);
  process.exitCode = 1;
});
