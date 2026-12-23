import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const bytesPerMB = 1_000_000;
const emptyMetric = (path) => ({ path, present: false, bytes: 0, mb: 0 });
const metric = (path, bytes) => ({ path, present: true, bytes, mb: bytes / bytesPerMB });
const inodeKey = ({ dev, ino }) => `${dev}:${ino}`;

function pathWithin(root, path) {
  const result = relative(root, resolve(root, path));
  if (isAbsolute(result) || result === ".." || result.startsWith(`..${sep}`)) {
    throw new Error(`Path is outside its measurement directory: ${path}`);
  }
  return result || ".";
}

function createScanner(root) {
  const stats = new Map();
  const directorySizes = new Map();

  function stat(path) {
    if (!stats.has(path)) {
      const parent = dirname(path);
      stats.set(path, parent === path || stat(parent)?.isDirectory()
        ? lstatSync(resolve(root, path), { throwIfNoEntry: false, bigint: true })
        : undefined);
    }
    return stats.get(path);
  }

  function list(path) {
    return stat(path)?.isDirectory() ? readdirSync(resolve(root, path)).sort() : [];
  }

  // Bytes of files with a single link, plus each multiply-linked file once by (device, inode), so a
  // hard-linked file (pnpm stores, Electron frameworks) is counted once however often it appears.
  const noLinks = new Map();
  function tally(path) {
    const entry = stat(path);
    if (entry?.isFile()) {
      return entry.nlink > 1n
        ? { plain: 0n, linked: new Map([[inodeKey(entry), entry.size]]) }
        : { plain: entry.size, linked: noLinks };
    }
    if (!entry?.isDirectory()) return { plain: 0n, linked: noLinks };
    if (!directorySizes.has(path)) {
      let plain = 0n;
      let linked = noLinks;
      for (const child of list(path)) {
        const part = tally(join(path, child));
        plain += part.plain;
        if (part.linked.size) {
          if (linked === noLinks) linked = new Map();
          for (const [key, bytes] of part.linked) linked.set(key, bytes);
        }
      }
      directorySizes.set(path, { plain, linked });
    }
    return directorySizes.get(path);
  }

  function size(path) {
    const { plain, linked } = tally(path);
    let total = plain;
    for (const bytes of linked.values()) total += bytes;
    return total;
  }

  return {
    stat,
    list,
    measure(path) {
      return stat(path)?.isDirectory() || stat(path)?.isFile()
        ? metric(path, Number(size(path)))
        : emptyMetric(path);
    },
  };
}

function measureApp(root, scanner, appPath, extraResources) {
  const resources = join(appPath, "Contents", "Resources");
  const resourceRoot = resolve(root, resources);
  const entries = extraResources.map((entry) => {
    const from = typeof entry === "string" ? entry : entry.from ?? ".";
    const to = pathWithin(resourceRoot, typeof entry === "string" ? entry : entry.to ?? ".");
    return { from, to, ...scanner.measure(join(resources, to)) };
  });

  const resourceGroups = [...new Set(entries.map(({ to }) => to.split(sep)[0]))]
    .filter((group) => group !== "." && entries.some(({ to }) => to.startsWith(group + sep)))
    .map((group) => scanner.measure(join(resources, group)));

  return {
    ...scanner.measure(appPath),
    frameworks: scanner.measure(join(appPath, "Contents", "Frameworks")),
    asar: scanner.measure(join(resources, "app.asar")),
    asarUnpacked: scanner.measure(join(resources, "app.asar.unpacked")),
    extraResources: entries,
    resourceGroups,
  };
}

/**
 * True for an archive name that carries `version` as a whole version (`Moshi-Hub-0.12.4-arm64.dmg`
 * for 0.12.4, not for 0.12.40 or 10.12.4). Without a version every archive counts.
 */
export function archiveVersionFilter(version) {
  if (!version) return () => true;
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Electron Builder appends the architecture and, for some archives, the platform.
  const pattern = new RegExp(`(?:^|[^0-9A-Za-z.+])v?${escaped}(?:-(?:arm64|x64|universal|ia32|armv7l)(?:-mac)?)?$`);
  return (name) => pattern.test(name.replace(/\.(?:dmg|zip)$/, ""));
}

export function measureWorkspaceBundle(workspaceRoot = process.cwd()) {
  const root = resolve(workspaceRoot);
  const scanner = createScanner(root);
  const pkg = scanner.stat("package.json")?.isFile()
    ? JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    : {};
  const release = pathWithin(root, pkg.build?.directories?.output ?? "release");
  const releaseEntries = scanner.list(release);
  const archives = { dmg: [], zip: [] };
  const otherVersionArchives = [];
  const appPaths = [];
  const currentVersion = archiveVersionFilter(pkg.version);

  for (const name of releaseEntries) {
    const path = join(release, name);
    if (scanner.stat(path)?.isFile()) {
      const kind = name.endsWith(".dmg") ? "dmg" : name.endsWith(".zip") ? "zip" : undefined;
      // Old releases pile up in release/; only this version's archives belong to this build.
      if (kind && !currentVersion(name)) otherVersionArchives.push(path);
      else if (kind) archives[kind].push(scanner.measure(path));
    } else if (scanner.stat(path)?.isDirectory()) {
      if (name.endsWith(".app")) appPaths.push(path);
      if (name === "mac" || name.startsWith("mac-")) {
        for (const app of scanner.list(path)) {
          const candidate = join(path, app);
          if (app.endsWith(".app") && scanner.stat(candidate)?.isDirectory()) appPaths.push(candidate);
        }
      }
    }
  }

  const archiveTotals = Object.fromEntries(Object.entries(archives).map(([kind, files]) => {
    const match = join(release, `*.${kind}`);
    const unique = new Map(files.map(({ path }) => {
      const entry = scanner.stat(path);
      return [inodeKey(entry), entry.size];
    }));
    return [kind, files.length
      ? metric(match, Number([...unique.values()].reduce((sum, bytes) => sum + bytes, 0n)))
      : emptyMetric(match)];
  }));

  if (!appPaths.length) {
    const macRelease = join(release, "mac-arm64");
    const name = `${pkg.build?.productName ?? pkg.productName ?? "Moshi Hub"}.app`;
    appPaths.push(join(macRelease, pathWithin(resolve(root, macRelease), name)));
  }

  const dependencies = scanner.list("node_modules")
    .filter((name) => !name.startsWith("."))
    .flatMap((name) => name.startsWith("@") ? scanner.list(join("node_modules", name))
      .map((pkgName) => join(name, pkgName)) : [name])
    .map((name) => ({ name, ...scanner.measure(join("node_modules", name)) }))
    .filter(({ path, present }) => present && scanner.stat(path).isDirectory())
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
    .slice(0, 15);

  return {
    schemaVersion: 1,
    project: { name: pkg.name ?? null, version: pkg.version ?? null },
    workspace: {
      release: scanner.measure(release),
      out: scanner.measure("out"),
      runtime: scanner.measure(join("build", "runtime")),
      remoteDaemon: scanner.measure(join("out", "remote-daemon")),
      nodeModules: scanner.measure("node_modules"),
    },
    archiveVersion: pkg.version ?? null,
    archives,
    otherVersionArchives,
    archiveTotals,
    apps: appPaths.map((path) => measureApp(root, scanner, path, pkg.build?.extraResources ?? [])),
    dependencies,
  };
}

function comparisonMetrics(report) {
  const rows = [
    ...Object.values(report.workspace),
    ...Object.values(report.archiveTotals),
    ...report.apps.flatMap((app) => [
      app, app.frameworks, app.asar, app.asarUnpacked, ...app.resourceGroups, ...app.extraResources,
    ]),
  ];
  return new Map(rows.map((row) => [row.path, row]));
}

export function compareBundleBaselines(current, baseline, { maxIncreaseMB = 0 } = {}) {
  const isMeasurement = (report) => report?.schemaVersion === 1 &&
    report.workspace && report.archiveTotals && Array.isArray(report.apps);
  if (!isMeasurement(current) || !isMeasurement(baseline)) {
    throw new Error("Expected bundle metrics with schemaVersion 1");
  }
  if (!Number.isFinite(maxIncreaseMB) || maxIncreaseMB < 0) {
    throw new Error("maxIncreaseMB must be a finite, non-negative number");
  }

  const currentRows = comparisonMetrics(current);
  const baselineRows = comparisonMetrics(baseline);
  const paths = new Set([...currentRows.keys(), ...baselineRows.keys()]);
  const changes = [...paths].map((path) => {
    const before = baselineRows.get(path) ?? emptyMetric(path);
    const after = currentRows.get(path) ?? emptyMetric(path);
    const comparable = before.present && after.present;
    const deltaBytes = comparable ? after.bytes - before.bytes : null;
    const deltaMB = comparable ? deltaBytes / bytesPerMB : null;
    return {
      path,
      baselinePresent: before.present,
      currentPresent: after.present,
      deltaBytes,
      deltaMB,
      deltaPercent: comparable && before.bytes > 0 ? deltaBytes / before.bytes * 100 : null,
      overLimit: comparable && deltaMB > maxIncreaseMB,
    };
  });
  return { maxIncreaseMB, changes, warnings: changes.filter(({ overLimit }) => overLimit) };
}

const escapeCell = (value) => value.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
const metricRow = ({ path, bytes, mb, present }, label = path) =>
  `| ${escapeCell(label)} | ${present ? "Yes" : "No"} | ${present ? bytes : "—"} | ${present ? mb.toFixed(3) : "—"} |`;
const sizeTable = (rows) => ["| Path | Present | Bytes | MB |", "| --- | --- | ---: | ---: |", ...rows];

export function formatBundleReportMarkdown(report, comparison = report.comparison) {
  const lines = [
    "# Moshi Hub bundle metrics",
    "",
    "Sizes are logical file bytes (1 MB = 1,000,000 bytes). Symlinks are excluded and hard-linked files are counted once. Parent rows include their children.",
    ...(report.archiveVersion ? ["", `Archives are those of version ${report.archiveVersion}; ${report.otherVersionArchives?.length ?? 0} archive(s) of other versions in the release folder are not counted.`] : []),
    "",
    "## Workspace and release archives",
    "",
    ...sizeTable([
      ...Object.values(report.workspace).map((entry) => metricRow(entry)),
      ...Object.values(report.archiveTotals).map((entry) => metricRow(entry)),
      ...Object.values(report.archives).flat().map((entry) => metricRow(entry)),
    ]),
  ];

  for (const app of report.apps) {
    lines.push("", `## ${basename(app.path)}`, "", ...sizeTable([
      ...[app, app.frameworks, app.asar, app.asarUnpacked, ...app.resourceGroups].map((entry) => metricRow(entry)),
      ...app.extraResources.map((entry) => metricRow(entry, `${entry.path} (from ${entry.from})`)),
    ]));
  }

  lines.push("", "## Top 15 installed dependency packages", "");
  if (report.dependencies.length) {
    lines.push(...sizeTable(report.dependencies.map((entry) => metricRow(entry))));
  } else {
    lines.push("No installed packages found.");
  }

  if (comparison) {
    lines.push(
      "", "## Baseline comparison", "",
      `Growth limit: ${comparison.maxIncreaseMB} MB. Warnings: ${comparison.warnings.length}.`,
      "",
      "| Path | Baseline present | Now present | Δ MB | Δ % | Warning |",
      "| --- | --- | --- | ---: | ---: | --- |",
      ...comparison.changes.map((change) => `| ${escapeCell(change.path)} | ${change.baselinePresent ? "Yes" : "No"} | ${change.currentPresent ? "Yes" : "No"} | ${change.deltaMB?.toFixed(3) ?? "—"} | ${change.deltaPercent?.toFixed(2) ?? "—"} | ${change.overLimit ? "Growth limit exceeded" : "—"} |`),
    );
  }
  return lines.join("\n") + "\n";
}

function main() {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean" },
      markdown: { type: "boolean" },
      root: { type: "string" },
      baseline: { type: "string" },
      "max-increase-mb": { type: "string" },
      "fail-on-increase": { type: "boolean" },
      "growth-exit-code": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("Usage: node measure-bundle.mjs [--json | --markdown] [--root <dir>] [--baseline <json>] [--max-increase-mb <mb>] [--fail-on-increase | --growth-exit-code <0-255>]");
    return;
  }
  if (values.json && values.markdown) throw new Error("Choose --json or --markdown");
  const exitOption = values["growth-exit-code"];
  if (exitOption !== undefined && (!/^\d+$/.test(exitOption) || Number(exitOption) > 255)) {
    throw new Error("--growth-exit-code must be an integer between 0 and 255");
  }
  if (exitOption !== undefined && values["fail-on-increase"]) {
    throw new Error("Choose --fail-on-increase or --growth-exit-code");
  }
  if (values.baseline === undefined &&
      (values["max-increase-mb"] !== undefined || values["fail-on-increase"] || exitOption !== undefined)) {
    throw new Error("Growth limits require --baseline");
  }
  const report = measureWorkspaceBundle(values.root);
  if (values.baseline !== undefined) {
    const baseline = JSON.parse(readFileSync(values.baseline, "utf8"));
    const limit = values["max-increase-mb"];
    if (limit !== undefined && !limit.trim()) throw new Error("--max-increase-mb requires a number");
    report.comparison = compareBundleBaselines(report, baseline.bundleMetrics ?? baseline, {
      maxIncreaseMB: limit === undefined ? 0 : Number(limit),
    });
    for (const { path, deltaMB } of report.comparison.warnings) {
      console.error(`Bundle growth warning: ${path} grew by ${deltaMB.toFixed(3)} MB`);
    }
    if (report.comparison.warnings.length) {
      process.exitCode = exitOption === undefined ? Number(values["fail-on-increase"] ?? false) : Number(exitOption);
    }
  }
  process.stdout.write(values.json ? JSON.stringify(report, null, 2) + "\n" : formatBundleReportMarkdown(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
