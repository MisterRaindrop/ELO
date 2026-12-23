import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { classifySeverity, loadSeverityRules } from "./triage.mjs";

const metrics = ["statements", "branches", "functions", "lines"];
const modules = ["src/main", "src/renderer/src", "src/daemon", "src/shared", "src/preload", "src/cli"];
const sourcePathPattern = new RegExp(`(?:^|/)((?:${modules.join("|")})/.+)$`);

function coverageMetrics(summary, label) {
  return Object.fromEntries(metrics.map((metric) => {
    const { covered, total } = summary?.[metric] ?? {};
    if (!Number.isSafeInteger(covered) || !Number.isSafeInteger(total) || covered < 0 || covered > total) {
      throw new Error(`Invalid coverage counts for ${label} (${metric})`);
    }
    // Match the JSON summary reporter's precision and empty-denominator convention.
    const pct = total === 0 ? 100 : Math.floor(covered * 10_000 / total) / 100;
    return [metric, { covered, total, pct }];
  }));
}

export function summarizeCoverage(summary, { root = process.cwd(), rules = loadSeverityRules() } = {}) {
  const total = coverageMetrics(summary?.total, "total");
  const moduleCounts = Object.fromEntries(modules.map((module) => [
    module, Object.fromEntries(metrics.map((metric) => [metric, { covered: 0, total: 0 }])),
  ]));
  const largeFiles = [];

  for (const [reportPath, counts] of Object.entries(summary)) {
    if (reportPath === "total") continue;
    const normalizedPath = reportPath.replaceAll("\\", "/");
    const relativePath = relative(root, resolve(root, normalizedPath)).replaceAll("\\", "/");
    // Copied reports can contain absolute paths from a different checkout or OS.
    const file = relativePath.startsWith("src/") ? relativePath : sourcePathPattern.exec(normalizedPath)?.[1];
    if (!file) continue;

    const coverage = coverageMetrics(counts, file);
    const module = modules.find((prefix) => file.startsWith(`${prefix}/`));
    if (module) {
      for (const metric of metrics) {
        moduleCounts[module][metric].covered += coverage[metric].covered;
        moduleCounts[module][metric].total += coverage[metric].total;
      }
    }

    const { lines } = coverage;
    if (lines.total >= 50) {
      largeFiles.push({ file, lines, uncoveredLines: lines.total - lines.covered });
    }
  }

  largeFiles.sort((a, b) =>
    a.lines.covered * b.lines.total - b.lines.covered * a.lines.total
    || b.uncoveredLines - a.uncoveredLines
    || a.file.localeCompare(b.file));

  return {
    total,
    modules: Object.fromEntries(modules.map((module) => [module, coverageMetrics(moduleCounts[module], module)])),
    lowCoverage: largeFiles.slice(0, 20).map((entry) => {
      const severity = classifySeverity({ file: entry.file }, rules);
      return { ...entry, severity: severity === "P0" || severity === "P1" ? severity : null };
    }),
  };
}

export function renderCoverageMarkdown(report) {
  const label = (metric) => metric[0].toUpperCase() + metric.slice(1);
  const percent = (metric) => `${metric.pct.toFixed(2)}%`;
  return [
    "# Coverage summary",
    "",
    "## Overall coverage",
    "",
    "| Metric | Covered | Total | Coverage |",
    "| --- | ---: | ---: | ---: |",
    ...metrics.map((metric) => {
      const coverage = report.total[metric];
      return `| ${label(metric)} | ${coverage.covered} | ${coverage.total} | ${percent(coverage)} |`;
    }),
    "",
    "## Coverage by module",
    "",
    `| Module | ${metrics.map(label).join(" | ")} |`,
    "| --- | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.modules).map(([module, coverage]) => {
      const cells = metrics.map((metric) => {
        const entry = coverage[metric];
        return `${entry.covered}/${entry.total} (${percent(entry)})`;
      });
      return `| ${module} | ${cells.join(" | ")} |`;
    }),
    "",
    "## Top 20 large files with lowest line coverage",
    "",
    "Files with at least 50 coverable lines.",
    "",
    "| File | Severity | Covered lines | Total lines | Line coverage | Uncovered lines |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...report.lowCoverage.map(({ file, severity, lines, uncoveredLines }) =>
      `| ${file.replaceAll("|", "\\|")} | ${severity ?? "—"} | ${lines.covered} | ${lines.total} | ${percent(lines)} | ${uncoveredLines} |`),
    "",
  ].join("\n");
}

function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string", default: "coverage/coverage-summary.json" },
      markdown: { type: "boolean" },
      json: { type: "boolean" },
      out: { type: "string" },
    },
  });
  if (values.json && values.markdown) throw new Error("Choose --json or --markdown");
  const report = summarizeCoverage(JSON.parse(readFileSync(values.input, "utf8")));
  const output = values.json ? `${JSON.stringify(report, null, 2)}\n` : renderCoverageMarkdown(report);
  if (values.out === undefined) {
    process.stdout.write(output);
  } else {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, output);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
