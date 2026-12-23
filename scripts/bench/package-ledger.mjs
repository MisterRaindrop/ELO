import { createHash } from "node:crypto";
import { closeSync, createReadStream, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";

export const DEFAULT_APP = "/Applications/ELO.app";
const INDEX_PREFIX_BYTES = 8;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const RESOURCE_NAMES = ["remote-daemon", "local-voice", "qwen-runtime"];

function stat(path) {
  return statSync(path, { throwIfNoEntry: false });
}

function asarIn(directory) {
  for (const relative of ["Contents/Resources", "resources", "Resources", "."]) {
    const resources = join(directory, relative);
    if (lstatSync(resources, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(join(resources, "app.asar"), { throwIfNoEntry: false })?.isFile()) return resources;
  }
  return null;
}

export function resolveAppLayout(input = DEFAULT_APP) {
  const root = realpathSync.native(resolve(input));
  if (!stat(root)?.isDirectory()) throw new Error(`Expected a bundle or build directory: ${input}`);

  let bundle = root;
  let resources = asarIn(root);
  if (resources === root && basename(dirname(root)) === "Contents") {
    bundle = dirname(dirname(root));
  } else if (resources === root && /^resources$/i.test(basename(root))) {
    bundle = dirname(root);
  } else if (!resources) {
    const candidates = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = join(root, entry.name);
      const direct = asarIn(child);
      if (direct) candidates.push([child, direct]);
      if (/^(?:mac|linux|win)(?:-|$)/.test(entry.name) && !direct) {
        for (const nested of readdirSync(child, { withFileTypes: true })) {
          if (!nested.isDirectory() || !nested.name.endsWith(".app")) continue;
          const app = join(child, nested.name);
          const appResources = asarIn(app);
          if (appResources) candidates.push([app, appResources]);
        }
      }
    }
    if (candidates.length !== 1) {
      throw new Error(`Expected one packaged app.asar under ${root}, found ${candidates.length}. Specify the built app with --app.`);
    }
    [[bundle, resources]] = candidates;
  }
  const isMacApp = resources === join(bundle, "Contents", "Resources");
  return { bundle, resources, isMacApp, asarPath: join(resources, "app.asar") };
}

export function sizeInBytes(bytes) {
  return { bytes, mib: bytes / 1024 ** 2 };
}

function readExactly(fd, bytes, position) {
  const buffer = Buffer.alloc(bytes);
  let offset = 0;
  while (offset < bytes) {
    const count = readSync(fd, buffer, offset, bytes - offset, position + offset);
    if (count === 0) throw new Error("Truncated ASAR");
    offset += count;
  }
  return buffer;
}

// ASAR stores a size pickle followed by a string pickle, both little endian.
export function readAsarIndex(archive) {
  const fd = openSync(archive, "r");
  try {
    const bytes = fstatSync(fd).size;
    const prefix = readExactly(fd, INDEX_PREFIX_BYTES, 0);
    const headerSize = prefix.readUInt32LE(4);
    const payloadOffset = INDEX_PREFIX_BYTES + headerSize;
    if (prefix.readUInt32LE(0) !== 4 || headerSize < 8 || headerSize > MAX_INDEX_BYTES || payloadOffset > bytes) {
      throw new Error("Invalid ASAR index size");
    }
    const header = readExactly(fd, headerSize, INDEX_PREFIX_BYTES);
    const jsonBytes = header.readUInt32LE(4);
    if (header.readUInt32LE(0) !== headerSize - 4 || 8 + Math.ceil(jsonBytes / 4) * 4 !== headerSize) {
      throw new Error("Invalid ASAR index pickle");
    }
    const { files } = JSON.parse(header.toString("utf8", 8, 8 + jsonBytes));
    if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Missing ASAR file tree");
    return { files, bytes, headerSize, payloadOffset };
  } finally {
    closeSync(fd);
  }
}

function packedPosition(index, entry, path) {
  const offset = Number(entry.offset);
  if (!/^\d+$/.test(String(entry.offset)) || !Number.isSafeInteger(offset) ||
      offset > index.bytes - index.payloadOffset - entry.size) {
    throw new Error(`Invalid ASAR payload offset for ${path}`);
  }
  return index.payloadOffset + offset;
}

export function readAsarAppVersion(archive) {
  const index = readAsarIndex(archive);
  const manifest = index.files["package.json"];
  if (!manifest || manifest.unpacked || !Number.isSafeInteger(manifest.size) ||
      manifest.size < 1 || manifest.size > 1024 ** 2) return null;
  const fd = openSync(archive, "r");
  try {
    const { version } = JSON.parse(readExactly(fd, manifest.size, packedPosition(index, manifest, "package.json")));
    return typeof version === "string" ? version : null;
  } finally {
    closeSync(fd);
  }
}

export async function hashAsar(archive) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  return hash.digest("hex");
}

function trackResidue(findings, origin, parts, isDirectory) {
  const staging = parts.findIndex((part, i) => parts[i - 1] === "out" && part.startsWith(".remote-daemon-"));
  if (staging !== -1) findings.staging.add(`${origin}:${parts.slice(0, staging + 1).join("/")}`);
  const [modules, scope, name] = parts.slice(-3);
  if (isDirectory && modules === "node_modules" && scope === "@anthropic-ai" && /^claude-agent-sdk-.+$/.test(name)) {
    findings.claudePlatformPackages.add(`${origin}:${parts.join("/")}`);
  }
}

function accounting() {
  const groups = new Map();
  const packages = new Map();
  const add = (map, key, bytes) => map.set(key, (map.get(key) ?? 0) + bytes);
  return {
    add(parts, bytes) {
      const [top, second, third] = parts;
      const group = top === "out" && second && parts.length > 2 ? `out/${second}` : top;
      add(groups, group, bytes);
      if (top === "node_modules" && second) {
        if (second.startsWith("@") && third && parts.length > 3) add(packages, `${second}/${third}`, bytes);
        else if (!second.startsWith("@") && parts.length > 2) add(packages, second, bytes);
      }
    },
    report() {
      return {
        byTopLevel: Object.fromEntries([...groups].sort().map(([key, bytes]) => [key, sizeInBytes(bytes)])),
        topNodeModules: [...packages].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
          .slice(0, 20).map(([name, bytes]) => ({ name, ...sizeInBytes(bytes) })),
      };
    },
  };
}

function auditAsar(archive, findings) {
  const index = readAsarIndex(archive);
  const packed = accounting();
  const unpacked = accounting();
  const extents = [];
  let packedBytes = 0;
  let declaredUnpackedBytes = 0;
  function visit(entries, prefix = []) {
    for (const [name, entry] of Object.entries(entries)) {
      if (!name || /[/\\\0]/.test(name) || name === "." || name === ".." || !entry || typeof entry !== "object") {
        throw new Error(`Invalid ASAR entry at ${[...prefix, name].join("/")}`);
      }
      const parts = [...prefix, name];
      trackResidue(findings, "app.asar", parts, Boolean(entry.files));
      if (entry.files) visit(entry.files, parts);
      else if (!Object.hasOwn(entry, "link")) {
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(`Invalid ASAR entry size: ${parts.join("/")}`);
        if (entry.unpacked) {
          declaredUnpackedBytes += entry.size;
          unpacked.add(parts, entry.size);
        } else {
          const start = packedPosition(index, entry, parts.join("/"));
          if (entry.size > 0) extents.push({ start, end: start + entry.size });
          packedBytes += entry.size;
          packed.add(parts, entry.size);
        }
      }
    }
  }
  visit(index.files);
  let previousEnd = index.payloadOffset;
  for (const { start, end } of extents.sort((a, b) => a.start - b.start)) {
    if (start < previousEnd) throw new Error("Overlapping ASAR payload entries");
    previousEnd = end;
  }
  return {
    total: sizeInBytes(index.bytes),
    indexHeader: sizeInBytes(index.headerSize),
    sizePrefix: sizeInBytes(INDEX_PREFIX_BYTES),
    packedPayload: sizeInBytes(packedBytes),
    unaccountedPayload: sizeInBytes(index.bytes - index.payloadOffset - packedBytes),
    indexedFiles: sizeInBytes(packedBytes + declaredUnpackedBytes),
    ...packed.report(),
    declaredUnpacked: { total: sizeInBytes(declaredUnpackedBytes), ...unpacked.report() },
  };
}

function walkFiles(root, onEntry, parts = []) {
  const info = lstatSync(join(root, ...parts), { throwIfNoEntry: false, bigint: true });
  if (!info) return;
  onEntry(parts, info);
  if (!info.isDirectory()) return;
  for (const name of readdirSync(join(root, ...parts)).sort()) walkFiles(root, onEntry, [...parts, name]);
}

export function collectPackageLedger(layout, artifactPaths = []) {
  const findings = { claudePlatformPackages: new Set(), staging: new Set() };
  const unpacked = accounting();
  const unpackedName = "app.asar.unpacked";
  const { bundle, resources, isMacApp, asarPath } = layout;
  const unpackedRoot = join(resources, unpackedName);
  const sections = [
    [bundle, "bundle"],
    ...RESOURCE_NAMES.map((name) => [join(resources, name), name]),
    [isMacApp ? join(bundle, "Contents", "Frameworks") : join(bundle, "Frameworks"), "Frameworks"],
    [unpackedRoot, unpackedName],
  ].map(([root, name]) => ({ root, name, files: new Set(), bytes: 0 }));
  walkFiles(bundle, (parts, info) => {
    const path = join(bundle, ...parts);
    const inUnpacked = path.startsWith(unpackedRoot + sep);
    const relative = inUnpacked ? path.slice(unpackedRoot.length + 1).split(sep) : parts;
    trackResidue(findings, inUnpacked ? unpackedName : "bundle", relative, info.isDirectory());
    if (!info.isFile()) return;
    const identity = `${info.dev}:${info.ino}`;
    const bytes = Number(info.size);
    for (const section of sections) {
      if (!path.startsWith(section.root + sep) || section.files.has(identity)) continue;
      section.files.add(identity);
      section.bytes += bytes;
      if (section.name === unpackedName) unpacked.add(relative, bytes);
    }
  });
  const totals = Object.fromEntries(sections.map(({ name, bytes }) => [name, bytes]));
  const archives = [...new Set(artifactPaths.map((path) => realpathSync.native(resolve(path))))].map((path) => {
    const type = extname(path).slice(1).toLowerCase();
    const info = stat(path);
    if (!["dmg", "zip"].includes(type) || !info?.isFile()) throw new Error(`Expected a DMG or ZIP file: ${path}`);
    return { path, type, ...sizeInBytes(info.size) };
  });
  return {
    bundle, app: isMacApp ? sizeInBytes(totals.bundle) : null, bundleTotal: sizeInBytes(totals.bundle),
    asar: auditAsar(asarPath, findings),
    asarUnpacked: { total: sizeInBytes(totals[unpackedName]), ...unpacked.report() },
    resources: Object.fromEntries(RESOURCE_NAMES.map((name) => [name, sizeInBytes(totals[name])])),
    frameworks: sizeInBytes(totals.Frameworks),
    archives,
    residues: Object.fromEntries(Object.entries(findings).map(([name, paths]) => [name, [...paths].sort()])),
  };
}
