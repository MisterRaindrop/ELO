#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { createReadStream, lstatSync, readdirSync, readFileSync, readlinkSync } = require("node:fs");
const { createRequire } = require("node:module");
const { homedir } = require("node:os");
const { basename, dirname, join, posix, resolve } = require("node:path");
const { StringDecoder } = require("node:string_decoder");

const MiB = 1024 * 1024;
const CHUNK_OVERLAP = 512;
const ENV_FILE = /^\.env(?:\.|$)/i;
const TEST_FILE = /(?:^test_.*\.py$|\.test\.)/i;
const RULE_FILES = new Set(["scripts/audit-package.cjs", "scripts/audit-package.test.mjs"]);
const LEGACY_REDACTION_FIXTURE = "crates/elo-knowledge/tests/fixtures/legacy-redaction.json";
const GENERIC_HOME_USERS = new Set(["runner", "iojs", "linuxbrew", "root", "ubuntu", "user", "me", "you", "dev", "alice", "bob"]);
function hostHomeRules() {
  const raw = (process.env.ELO_AUDIT_HOST_HOME || homedir() || "").replace(/[\\/]+$/, "");
  const match = raw.match(/^(?:\/(?:Users|home)\/([^/]+)|[A-Z]:\\Users\\([^\\]+))$/i);
  if (!match) return [];
  const user = (match[1] || match[2] || "").toLowerCase();
  if (!user || GENERIC_HOME_USERS.has(user)) return [];
  const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [["developer home path", new RegExp(`${escaped}(?=[/\\\\\\s'"\`\\0]|$)`, "i")]];
}
const RULES = [
  ["fixed LiveKit key", /["']devkey["']|^[\t ]*devkey[\t ]*:|\bLIVEKIT_(?:API_)?KEY[\t ]*=[\t ]*devkey(?=[\s;#]|$)/m],
  ["private key", /-----BEGIN (?:[A-Z0-9]+ ){0,5}PRIVATE KEY-----/],
  ["GitHub token", /(?:gh[pousr]_[a-z0-9]{36}|github_pat_[a-z0-9_]{70,255})/i],
  ["GitLab token", /glpat-[a-z0-9_-]{20,255}/i],
  ["Anthropic API key", /sk-ant-(?:api\d{2}-)?[a-z0-9_-]{40,255}/i],
  ["OpenAI API key", /sk-(?:(?:proj|svcacct)-[a-z0-9_-]{40,255}|[a-z0-9]{48}(?![a-z0-9_-]))/i],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["Google API key", /(?<![A-Za-z0-9_+/])AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/],
  ["Slack token", /xox[baprs]-\d{8,15}-[a-z0-9-]{10,255}/i],
  ["Hugging Face token", /hf_[a-z0-9]{30,255}/i],
  ["npm token", /npm_[a-z0-9]{36}/i],
  ["Groq API key", /gsk_[a-z0-9]{40,255}/i],
  ["OpenRouter API key", /sk-or-v1-[a-f0-9]{64}/i],
];
const FORBIDDEN_SDK = /(?:^|[\\/])node_modules[\\/]@anthropic-ai[\\/](?:claude-agent-sdk-[^\\/]*|sdk)(?:[\\/]|$)/i;
// These upstream key parsers carry the PEM header as a format marker.
const PEM_PARSER = /^app\.asar:node_modules\/(?:(?:livekit-server-sdk\/node_modules\/)?jose\/dist\/.+\/key\/import\.js|@anthropic-ai\/claude-agent-sdk\/bridge\.mjs)$/;
const PEM_MATERIAL = /-----BEGIN (?:[A-Z0-9]+ ){0,5}PRIVATE KEY-----(?:\r?\n|\\(?:r\\)?n)[A-Za-z0-9+/]/;

// The default applies to each file, including source maps. Allow larger known
// binaries by exact role and component, with room for routine release growth.
const LARGE_FILES = [
  ["Resources/local-voice", /^local-voice\/livekit-server$/, 80],
  ["Resources/qwen-runtime", /^qwen-runtime\/uv$/, 55],
  ["Resources/remote-daemon", /^remote-daemon\/node-v[\d.]+-linux-(?:x64|arm64)\.tar\.gz$/, 70],
  ["remote-daemon tar", /^node-v[\d.]+-linux-(?:x64|arm64)\/bin\/node$/, 150],
];

function extraRules() {
  // Optional JSON array of case-insensitive literal strings kept outside the source tree.
  const file = process.env.ELO_AUDIT_EXTRA_RULES_FILE || process.env.MOSHI_AUDIT_EXTRA_RULES_FILE;
  if (!file) return [];
  let values;
  try {
    values = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Cannot read the audit extra rules file as JSON");
  }
  if (!Array.isArray(values) || values.some((value) =>
    typeof value !== "string" || !value.trim() || value.length > CHUNK_OVERLAP)) {
    throw new Error(`Audit extra rules must be an array of non-empty strings of at most ${CHUNK_OVERLAP} characters`);
  }
  if (!values.length) return [];
  const literals = values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return [["extra blocklist match", new RegExp(literals.join("|"), "iu")]];
}

function scrub(value, rules = RULES) {
  return rules.reduce((text, [label, pattern]) =>
    text.replace(new RegExp(pattern.source, pattern.flags + "g"), `[${label}]`), value);
}

function auditState() {
  const findings = new Set();
  const components = new Map();
  const rules = [...hostHomeRules(), ...RULES, ...extraRules()];
  return {
    findings,
    components,
    rules,
    scrub: (value) => scrub(value, rules),
    report(path, reason) {
      findings.add(`${JSON.stringify(scrub(path, rules))}: ${reason}`);
    },
    count(component, path, size) {
      if (!components.has(component)) {
        components.set(component, { files: 0, bytes: 0, maps: 0, mapBytes: 0 });
      }
      const totals = components.get(component);
      totals.files++;
      totals.bytes += size;
      if (/\.map$/i.test(path)) {
        totals.maps++;
        totals.mapBytes += size;
      }
    },
  };
}

function inspectText(state, path, text, matches = new Set()) {
  for (const [label, rule] of state.rules) {
    const pattern = label === "private key" && PEM_PARSER.test(path) ? PEM_MATERIAL : rule;
    if (matches.has(label) || !pattern.test(text)) continue;
    state.report(path, label);
    matches.add(label);
  }
}

function inspectChunks(state, path) {
  const matches = new Set();
  const decoder = new StringDecoder("utf8");
  let tail = "";
  return (chunk) => {
    const text = tail + decoder.write(chunk);
    inspectText(state, path, text, matches);
    tail = text.slice(-CHUNK_OVERLAP);
  };
}

async function inspectStream(state, path, stream) {
  const inspect = inspectChunks(state, path);
  for await (const chunk of stream) inspect(chunk);
}

function inspectName(state, label, relative, packaged) {
  inspectText(state, label, relative);
  if (packaged && FORBIDDEN_SDK.test(relative)) state.report(label, "forbidden packaged Anthropic SDK");
  if (packaged && /\.(?:provisionprofile|mobileprovision)$/i.test(relative)) {
    state.report(label, "provisioning profile outside the app bundle signing location");
  }
  const segments = relative.split(/[\\/]/);
  for (const segment of segments) {
    if (packaged && TEST_FILE.test(segment)) state.report(label, "packaged test file");
    if (ENV_FILE.test(segment) && (packaged || !/\.(example|sample|template)$/i.test(segment))) {
      state.report(label, "environment file");
    }
  }
}

function inspectSize(state, component, label, relative, size) {
  state.count(component, relative, size);
  const limit = LARGE_FILES.find(([group, pattern]) => group === component && pattern.test(relative))?.[2] ?? 32;
  if (size <= limit * MiB) return true;
  state.report(label, `unexpected file size (${(size / MiB).toFixed(1)} MiB; limit ${limit} MiB)`);
  return false;
}

async function auditRepo(root = resolve(__dirname, "..")) {
  const state = auditState({ packaged: false });
  const trackedAndNew = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 32 * MiB,
  });
  for (const file of new Set(trackedAndNew.split("\0"))) {
    if (!file || RULE_FILES.has(file)) continue;
    const fullPath = join(root, file);
    const info = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!info) continue;
    inspectName(state, file, file, false);
    if (info.isSymbolicLink()) inspectText(state, file, readlinkSync(fullPath));
    if (info.isFile()) {
      state.count("repository", file, info.size);
      // The redactor's compatibility fixture stores synthetic secrets verbatim.
      if (file !== LEGACY_REDACTION_FIXTURE) {
        await inspectStream(state, file, createReadStream(fullPath));
      }
    }
  }
  return state;
}

function validArchivePath(relative) {
  return Boolean(relative) && !/[\\\0]/.test(relative) && !/^[A-Za-z]:/.test(relative)
    && relative.split("/").every((part) => part && part !== "." && part !== "..");
}

async function auditAsar(state, archive, asar) {
  const size = lstatSync(archive).size;
  const { header, headerSize } = asar.getRawHeader(archive);
  const startOfFiles = 8 + headerSize; // The ASAR size pickle is eight bytes.
  async function visit(files, prefix = "") {
    for (const [name, entry] of Object.entries(files)) {
      const relative = prefix + name;
      const label = `app.asar:${relative}`;
      inspectName(state, label, relative, true);
      if (!validArchivePath(relative) || name.includes("/")) {
        state.report(label, "invalid ASAR entry path");
        continue;
      }
      if (entry.files) {
        await visit(entry.files, `${relative}/`);
      } else if ("link" in entry) {
        inspectText(state, label, entry.link);
        if (!validArchivePath(entry.link)) state.report(label, "invalid ASAR link");
      } else if (entry.unpacked) {
        const unpacked = lstatSync(join(`${archive}.unpacked`, relative), { throwIfNoEntry: false });
        // Signing can change native files' sizes after the ASAR was created.
        if (!unpacked?.isFile()) {
          state.report(label, "ASAR unpacked entry is missing or not a regular file");
        }
      } else {
        const offset = Number(entry.offset);
        const start = startOfFiles + offset;
        if (!/^\d+$/.test(entry.offset) || !Number.isSafeInteger(entry.size) || entry.size < 0
            || !Number.isSafeInteger(start) || start + entry.size > size) {
          state.report(label, "invalid ASAR entry offset or size");
        } else if (inspectSize(state, "app.asar", label, relative, entry.size) && entry.size) {
          await inspectStream(state, label, createReadStream(archive, { start, end: start + entry.size - 1 }));
        }
      }
    }
  }
  await visit(header.files);
}

async function auditTar(state, archive, label, tar) {
  let fileCount = 0;
  // Read tar metadata and contents in place, including GNU long names and PAX
  // entries, without extracting or executing anything from the archive.
  await tar.list({
    file: archive,
    strict: true,
    async onReadEntry(entry) {
      const relative = entry.path.replace(/^\.\//, "").replace(/\/$/, "");
      if ((!relative || relative === ".") && entry.type === "Directory") return;
      const name = `${label}:${relative}`;
      inspectName(state, name, relative, true);
      if (!validArchivePath(relative)) state.report(name, "invalid tar entry path");
      if (entry.type === "Directory") return;
      if (entry.type !== "File" && entry.type !== "OldFile") {
        state.report(name, `unexpected tar entry type (${entry.type})`);
        return;
      }
      fileCount++;
      if (inspectSize(state, "remote-daemon tar", name, relative, entry.size)) {
        const inspect = inspectChunks(state, name);
        if (typeof entry.on === "function") {
          entry.on("data", inspect);
        } else if (typeof entry.bytes === "function") {
          inspect(Buffer.from(await entry.bytes()));
        }
      }
    },
  });
  if (!fileCount) state.report(label, "empty remote-daemon archive");
}

async function auditResources(state, resources, tar, relative = "") {
  for (const entry of readdirSync(join(resources, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = relative ? `${relative}/${entry.name}` : entry.name;
    if (file === "app.asar") continue;
    const [top] = file.split("/");
    const unpacked = top === "app.asar.unpacked";
    const component = unpacked ? top : relative || entry.isDirectory() ? `Resources/${top}` : "Resources";
    const label = `Resources/${file}`;
    const fullPath = join(resources, file);
    inspectName(state, label, file, true);
    if (top === "mac-icloud-keychain" && !(file === top && entry.isDirectory()) &&
        !(file === "mac-icloud-keychain/elo-icloud-keychain.node" && entry.isFile())) {
      state.report(label, "unexpected Apple Keychain resource");
    }
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(fullPath);
      inspectText(state, label, target);
      const resolvedTarget = posix.normalize(posix.join(dirname(file).replace(/\\/g, "/"), target));
      if (posix.isAbsolute(target) || !validArchivePath(resolvedTarget)) {
        state.report(label, "resource symlink escapes Resources");
      }
    } else if (entry.isDirectory()) {
      await auditResources(state, resources, tar, file);
    } else if (entry.isFile()) {
      const size = lstatSync(fullPath).size;
      const componentPath = unpacked ? file.slice(top.length + 1) : file;
      if (!inspectSize(state, component, label, componentPath, size)) continue;
      if (top === "remote-daemon" && /\.(?:tar(?:\.gz)?|tgz)$/i.test(file)) {
        await auditTar(state, fullPath, label, tar);
      } else {
        await inspectStream(state, label, createReadStream(fullPath));
      }
    } else {
      state.report(label, "unexpected resource entry type");
    }
  }
}

async function auditApp(appPath) {
  const fromBuilder = createRequire(require.resolve("app-builder-lib"));
  const asar = fromBuilder("@electron/asar");
  const tar = fromBuilder("tar");
  const state = auditState();
  const resources = appPath.toLowerCase().endsWith(".app")
    ? join(appPath, "Contents", "Resources") : join(appPath, "resources");
  if (appPath.toLowerCase().endsWith(".app")) {
    const label = "Contents/embedded.provisionprofile";
    const profile = join(appPath, label);
    const info = lstatSync(profile, { throwIfNoEntry: false });
    if (info && !info.isFile()) state.report(label, "expected a regular provisioning profile");
    else if (info && inspectSize(state, "Contents", label, label, info.size)) {
      await inspectStream(state, label, createReadStream(profile));
    }
  }
  const archive = join(resources, "app.asar");
  if (!lstatSync(archive, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Packaged app is missing a regular app.asar file");
  }
  await auditAsar(state, archive, asar);
  await auditResources(state, resources, tar);
  return state;
}

function assertClean(state) {
  console.log("[audit-package] Component sizes (remote tar members shown uncompressed):");
  for (const [component, stats] of [...state.components].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${state.scrub(component)}: ${stats.files} files / ${(stats.bytes / MiB).toFixed(2)} MiB; ${stats.maps} .map / ${(stats.mapBytes / MiB).toFixed(2)} MiB`);
  }
  if (state.findings.size) {
    const findings = [...state.findings].sort();
    throw new Error(`${findings.length} finding(s)\n${findings.join("\n")}`);
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === "--repo") {
    assertClean(await auditRepo());
  } else if (args.length === 2 && args[0] === "--app" && args[1]) {
    assertClean(await auditApp(resolve(args[1])));
  } else if (args.length > 1 && args[0] === "--remote-daemon") {
    const tar = createRequire(require.resolve("app-builder-lib"))("tar");
    const state = auditState();
    for (const archive of args.slice(1)) {
      const relative = `remote-daemon/${basename(archive)}`;
      const label = `Resources/${relative}`;
      inspectName(state, label, relative, true);
      if (inspectSize(state, "Resources/remote-daemon", label, relative, lstatSync(archive).size)) {
        await auditTar(state, resolve(archive), label, tar);
      }
    }
    assertClean(state);
  } else {
    throw new Error("Usage: node scripts/audit-package.cjs --repo | --app <appPath> | --remote-daemon <archive>...");
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[audit-package] ${scrub(error.message)}`);
    process.exitCode = 1;
  });
}

module.exports = { assertClean, auditApp, auditRepo };
