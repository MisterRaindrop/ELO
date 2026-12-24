import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { approvedReview, parseReview, patchDigest, verificationScope, verifiedEvidence } from "./autofix-pipeline.mjs";
import { parseDiff, validRepoPath } from "./guard-diff.mjs";
import { providers } from "./llm/router.mjs";
import { failureFingerprint, markdownText, redactText } from "./triage.mjs";

const fullCommit = /^[0-9a-f]{40}$/;
const repoName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const fingerprintMarker = (fingerprint) => `<!-- nightly-fingerprint:${fingerprint} -->`;

export function validateBundle(bundle) {
  if (bundle?.readyToPublish !== true) throw new Error("Candidate did not pass the publication gate");
  const { failure, guard, source, verification, review, fixer, reviewer, patch } = bundle;
  if (bundle.version !== 1 || bundle.status !== "approved" ||
      !/^[0-9a-f]{64}$/.test(failure?.fingerprint) || !validRepoPath(failure.file) ||
      !["P0", "P1"].includes(failure.severity) || typeof failure.testName !== "string" ||
      typeof failure.errorHead !== "string" ||
      failureFingerprint(failure.file, failure.testName, failure.errorHead) !== failure.fingerprint ||
      !fullCommit.test(source?.head) || !fullCommit.test(source?.lastGreen) || source.head === source.lastGreen ||
      guard?.passed !== true || !Array.isArray(guard.violations) || guard.violations.length !== 0 ||
      typeof guard.securitySensitive !== "boolean" || !verifiedEvidence(verification, failure.fingerprint) ||
      !Object.hasOwn(providers, fixer?.provider) || !Object.hasOwn(providers, reviewer?.provider) ||
      fixer.provider === reviewer.provider || !approvedReview(parseReview(review, guard.securitySensitive), guard.securitySensitive) ||
      typeof patch !== "string" || patch.length > 256_000 || patchDigest(patch) !== bundle.patchSha256 ||
      !verificationScope(parseDiff(patch)) || redactText(patch) !== patch ||
      typeof bundle.rootCause !== "string" || !bundle.rootCause.trim()) {
    throw new Error("Invalid candidate evidence or patch");
  }
  return bundle;
}

function shellQuote(value) {
  return "'" + redactText(value).replaceAll("'", "'\\''").replace(/[\r\n\x00-\x1f\x7f]/g, " ") + "'";
}

function oneLine(value) {
  return redactText(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

function fencedCommand(command) {
  const longest = (command.match(/~+/g) ?? []).reduce((max, run) => Math.max(max, run.length + 1), 3);
  const fence = "~".repeat(longest);
  return [`${fence}sh`, command, fence];
}

function prDraft(bundle, now) {
  const { failure, source, guard, fixer, reviewer, review, usage, artifacts } = bundle;
  const day = now.toISOString().slice(0, 10).replaceAll("-", "");
  const branch = `nightly/fix-${day}-${failure.fingerprint.slice(0, 8)}`;
  const title = oneLine(`[${failure.severity}] Nightly fix for ${failure.testName}`).slice(0, 200);
  const titlePattern = `^${failure.testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
  const vitestConfig = failure.file.startsWith("src/") ? "vitest.config.ts" : "vitest.nightly.config.ts";
  const command = [
    `TZ=${shellQuote(source.timezone || "UTC")} npx vitest run --configLoader runner -c ${vitestConfig}`,
    `-t ${shellQuote(titlePattern)} -- ${shellQuote(failure.file)}`,
  ].join(" ");
  const clean = markdownText;
  const number = (value) => Number.isSafeInteger(value) && value >= 0 ? String(value) : "unavailable";
  const body = [
    "## Five-minute acceptance",
    "",
    `**${failure.severity} · approved for Draft PR**`,
    "",
    `- Source run ${clean(source.origin || "unavailable")}`,
    `- Tested commit \`${source.head}\` · last green \`${source.lastGreen}\` · time zone ${clean(source.timezone || "UTC")}`,
    `- Test ${clean(failure.file)} / ${clean(failure.testName)}`,
    `- Fingerprint \`${failure.fingerprint}\``,
    "",
    "### Reproduce",
    "",
    "Run on the tested commit to see the failure, then on the Draft PR branch to verify the fix.",
    "",
    ...fencedCommand(command),
    "",
    "### Root cause",
    "",
    clean(bundle.rootCause),
    "",
    "| Independent check | Result |",
    "| --- | --- |",
    `| Red on tested commit | Failed with matching fingerprint \`${failure.fingerprint}\` |`,
    "| Green with patch | Target passed |",
    "| Typecheck | Passed |",
    "| Core L1/L2 regressions | Passed |",
    "",
    "### Diff guard and cross-provider review",
    "",
    `- Guard passed · ${number(guard.stats?.files)} files · ${number(guard.stats?.changedLines)} changed lines`,
    ...(guard.warnings ?? []).map((warning) => `- ${clean(warning)}`),
    `- Fixer ${clean(fixer.provider)} / ${clean(fixer.model)} · reviewer ${clean(reviewer.provider)} / ${clean(reviewer.model)} · ${review.verdict}`,
    `- Reviewer confirmed the bug, root cause and test integrity. Side effects reported: ${clean(review.sideEffects)}`,
    ...(guard.securitySensitive ? [`- Security conclusion ${clean(review.securityConclusion)}`] : []),
    ...review.findings.map((finding) => `- ${clean(finding)}`),
    "",
    "### Screenshots or traces",
    "",
    `- Before ${clean(artifacts?.before || "unavailable")}`,
    `- After ${clean(artifacts?.after || "unavailable")}`,
    "",
    `Model usage · ${number(usage?.calls)} calls · ${number(usage?.reportedTokens)} reported tokens · ${number(usage?.chargedTokens)} tokens counted against run budget`,
    "",
    fingerprintMarker(failure.fingerprint),
  ].join("\n");
  return { title, branch, labels: ["bug", "nightly-autofix", failure.severity], body: redactText(body) };
}

export async function openPr({
  bundle, publish = false, token = process.env.GH_TOKEN, repository = process.env.GITHUB_REPOSITORY,
  base = process.env.GITHUB_BASE_REF, now = new Date(), github = githubClient,
}) {
  validateBundle(bundle);
  const draft = prDraft(bundle, now);
  if (!publish) return { status: "dry_run", ...draft };
  if (typeof token !== "string" || !token.trim()) throw new Error("--publish requires GH_TOKEN");
  if (!repoName.test(repository) || !validRepoPath(base) || base.startsWith("-")) {
    throw new Error("Publishing requires a valid GitHub repository and base branch");
  }
  const client = github({ token, repository });
  const marker = fingerprintMarker(bundle.failure.fingerprint);
  const lookup = async () => (await client.listOpen()).find((pr) => pr.body?.includes(marker));
  const existing = await lookup();
  if (existing) return { status: "skipped_existing", number: existing.number };

  const labels = (await client.listLabels()).filter((label) => draft.labels.includes(label));
  try {
    await client.pushCandidate({ bundle, branch: draft.branch });
    const url = await client.createDraft({ ...draft, labels, base });
    return { status: "published", url: oneLine(url) };
  } catch (error) {
    const concurrent = await lookup();
    if (concurrent) return { status: "skipped_existing", number: concurrent.number };
    throw error;
  }
}

function githubClient({ token, repository }) {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8",
    GH_TOKEN: token, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const run = (program, args, options = {}) => {
    const { env: extraEnv, ...rest } = options;
    const result = spawnSync(program, args, {
      env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 90_000, maxBuffer: 32 * 1024 * 1024, ...rest,
    });
    if (result.status !== 0) throw new Error(`${program} operation failed`);
    return result.stdout;
  };
  const gh = (args, options) => run("gh", args, options);
  const git = (args, options) => run("git", ["-c", "core.hooksPath=/dev/null", ...args], options);
  const list = (path) => JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repository}/${path}`])).flat();
  return {
    listOpen: () => list("pulls?state=open&per_page=100"),
    listLabels: () => list("labels?per_page=100").map(({ name }) => name),
    pushCandidate({ bundle, branch }) {
      const directory = mkdtempSync(join(tmpdir(), "moshi-draft-index-"));
      const ref = `refs/heads/${branch}`;
      const remote = `https://github.com/${repository}.git`;
      const transport = { env: {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
      } };
      const index = { env: { GIT_INDEX_FILE: join(directory, "index") } };
      try {
        const { source, patch } = bundle;
        git(["merge-base", "--is-ancestor", source.head, "HEAD"]);
        git(["merge-base", "--is-ancestor", source.lastGreen, source.head]);
        git(["read-tree", source.head], index);
        git(["apply", "--cached", "--whitespace=nowarn", "-"], { ...index, input: patch });
        const tree = git(["write-tree"], index).trim();
        const paths = git(["diff-tree", "--name-only", "--no-renames", "-rz", source.head, tree])
          .split("\0").filter(Boolean).sort();
        if (JSON.stringify(paths) !== JSON.stringify(parseDiff(patch).map(({ path }) => path).sort())) {
          throw new Error("Staged tree did not match the verified patch paths");
        }
        const existing = git(["ls-remote", "--heads", remote, ref], transport).trim().split(/\s/)[0];
        if (existing) {
          const commit = JSON.parse(gh(["api", `repos/${repository}/git/commits/${existing}`]));
          if (commit.tree?.sha !== tree || commit.parents?.length !== 1 || commit.parents[0]?.sha !== source.head) {
            throw new Error("Existing draft branch has different content");
          }
          return;
        }
        const identity = { GIT_AUTHOR_NAME: "Moshi Hub Nightly", GIT_COMMITTER_NAME: "Moshi Hub Nightly",
          GIT_AUTHOR_EMAIL: "nightly-autofix@users.noreply.github.com", GIT_COMMITTER_EMAIL: "nightly-autofix@users.noreply.github.com" };
        const commit = git(["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", source.head,
          "-m", `Nightly fix ${bundle.failure.fingerprint.slice(0, 8)}`], { env: identity }).trim();
        git(["push", "--no-verify", `--force-with-lease=${ref}:`, remote, `${commit}:${ref}`], transport);
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    },
    createDraft({ branch, title, base, labels, body }) {
      const directory = mkdtempSync(join(tmpdir(), "moshi-draft-body-"));
      try {
        const file = join(directory, "body.md");
        writeFileSync(file, body, { mode: 0o600 });
        return gh(["pr", "create", "--draft", "--repo", repository, "--base", base, "--head", branch,
          "--title", title, "--body-file", file, ...labels.flatMap((label) => ["--label", label])]).trim();
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    },
  };
}

async function cli() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, bundle: { type: "string" }, publish: { type: "boolean" },
    repository: { type: "string" }, base: { type: "string" },
  } });
  if (values.help) {
    console.log("Usage: node scripts/autotest/open-pr.mjs --bundle FILE [--publish --repository OWNER/REPO --base BRANCH]\nDefaults to dry-run. Publishing requires GH_TOKEN.");
    return;
  }
  if (!values.bundle) throw new Error("--bundle is required");
  const raw = readFileSync(values.bundle, "utf8");
  if (raw.length > 512_000) throw new Error("Candidate bundle exceeds size limit");
  const result = await openPr({ bundle: JSON.parse(raw), publish: values.publish, repository: values.repository, base: values.base });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch((error) => {
    console.error(redactText(error.message));
    process.exitCode = 1;
  });
}
