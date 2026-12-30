#!/usr/bin/env bash
# One-click macOS signed, notarized, auto-updatable GitHub Release helper for ELO.
# Automates: version bump, English release notes & changelog generation, main push,
# locale/caffeinate/proxy handling, full build + Apple signing/notarization, and GitHub upload.
set -euo pipefail

cd "$(dirname "$0")/.."

usage() {
  cat <<'EOF'
Usage:
  bash scripts/oneclick-release-mac.sh [patch|minor|major|X.Y.Z] [options]
  npm run release:oneclick -- [patch|minor|major|X.Y.Z] [options]

Options:
  --mode <local|always|draft|prerelease|never>  Publish mode (default: always)
  --install                               Install and open the verified app before uploading
  --skip-tests                            Skip npm test (default: run tests)
  --summary "<English highlight>"         Custom one-line English highlight for release notes
  --publish-only                          Skip bump/build/notarize and only upload/publish existing release/ assets
  --skip-bump                             Build and publish current package.json version without bumping/committing
  --keep-proxy                            Keep existing http_proxy/https_proxy/all_proxy during GitHub upload
  --dry-run                               Preview next version and generated release notes without modifying files
  -h, --help                              Show this help

Examples:
  npm run release:oneclick -- --mode local
  npm run release:oneclick -- patch
  npm run release:oneclick -- 0.21.3 --summary "Improve startup speed and fix reconnect race"
  npm run release:oneclick -- patch --mode draft
  npm run release:oneclick -- --publish-only
  npm run release:oneclick -- patch --dry-run
EOF
}

version_arg=""
publish_mode="always"
custom_summary=""
publish_only=0
skip_bump=0
skip_tests=0
keep_proxy=0
dry_run=0

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --mode)
      publish_mode="${2:-}"
      shift 2
      ;;
    --summary)
      custom_summary="${2:-}"
      shift 2
      ;;
    --publish-only)
      publish_only=1
      skip_bump=1
      shift
      ;;
    --skip-bump)
      skip_bump=1
      shift
      ;;
    --install)
      export ELO_INSTALL_AFTER_VERIFY=1
      shift
      ;;
    --skip-tests)
      skip_tests=1
      shift
      ;;
    --keep-proxy)
      keep_proxy=1
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [[ -n "$version_arg" ]]; then
        echo "Unexpected extra argument: $1" >&2
        usage >&2
        exit 1
      fi
      version_arg="$1"
      shift
      ;;
  esac
done

case "$publish_mode" in
  local)
    # Local builds must never bump the version, commit notes or push main.
    skip_bump=1
    ;;
  always|draft|prerelease|never) ;;
  *)
    echo "Invalid --mode: $publish_mode (expected local|always|draft|prerelease|never)" >&2
    exit 1
    ;;
esac

if [[ "$publish_only" -eq 1 && ( "$publish_mode" == local || "$publish_mode" == never ) ]]; then
  echo "Error: --publish-only requires an upload mode (always, draft or prerelease)." >&2
  exit 1
fi

# Enforce English git messages AND full UTF-8 (avoids zh_CN git test failures & C-locale tmux failures).
export LC_ALL=en_US.UTF-8
export LANG=en_US.UTF-8

if [[ "$publish_mode" != local && -f "$HOME/.moshi/signing/notarize.env" ]]; then
  # shellcheck disable=SC1090
  source "$HOME/.moshi/signing/notarize.env"
fi

# Prefer direct GitHub connectivity when reachable (avoids slow/flaky local proxies during 500+ MB uploads).
maybe_unset_slow_proxy() {
  if [[ "$keep_proxy" -eq 1 || "$publish_mode" == local ]]; then
    return 0
  fi
  if [[ -n "${http_proxy:-}${https_proxy:-}${HTTP_PROXY:-}${HTTPS_PROXY:-}${all_proxy:-}${ALL_PROXY:-}" ]]; then
    if env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
      curl -fsS -o /dev/null --max-time 4 https://api.github.com/zen 2>/dev/null; then
      echo "[oneclick-release] Direct GitHub connection is healthy; unsetting shell proxy for fast upload."
      unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
    fi
  fi
}

ensure_gh_token() {
  if [[ "$publish_mode" == "never" || "$publish_mode" == local ]]; then
    return 0
  fi
  if [[ -z "${GH_TOKEN:-}" ]]; then
    if command -v gh >/dev/null && gh auth token >/dev/null 2>&1; then
      export GH_TOKEN="$(gh auth token)"
    else
      echo "Error: GH_TOKEN is not set and 'gh auth token' failed. Run 'gh auth login' first." >&2
      exit 1
    fi
  fi
}

current_version="$(node -p 'require("./package.json").version')"

compute_next_version() {
  local current="$1"
  local arg="$2"
  node - "$current" "$arg" <<'JS'
const [current, arg] = process.argv.slice(2);
const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
if (!match) {
  console.error(`Unsupported current version: ${current}`);
  process.exit(1);
}
let [major, minor, patch] = match.slice(1).map(Number);
if (!arg || arg === "patch") {
  console.log(`${major}.${minor}.${patch + 1}`);
} else if (arg === "minor") {
  console.log(`${major}.${minor + 1}.0`);
} else if (arg === "major") {
  console.log(`${major + 1}.0.0`);
} else if (/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(arg)) {
  console.log(arg);
} else {
  console.error(`Invalid version argument: ${arg} (use patch, minor, major, or X.Y.Z)`);
  process.exit(1);
}
JS
}

if [[ "$publish_only" -eq 1 ]]; then
  maybe_unset_slow_proxy
  ensure_gh_token
  release_type=draft
  if [[ "$publish_mode" == "prerelease" ]]; then
    release_type=prerelease
  elif [[ "$publish_mode" == "always" ]]; then
    release_type=release
  fi
  export RELEASE_TAG="v${current_version}"
  export RELEASE_TYPE="$release_type"
  echo "[oneclick-release] Publishing existing local artifacts for ${RELEASE_TAG} (type=${RELEASE_TYPE})..."
  caffeinate -i bash scripts/publish-mac-release.sh
  exit 0
fi

if [[ "$skip_bump" -eq 0 ]]; then
  next_version="$(compute_next_version "$current_version" "${version_arg:-patch}")"
else
  next_version="$current_version"
fi
next_tag="v${next_version}"
today="$(date '+%Y-%m-%d')"

if [[ "$skip_bump" -eq 0 && "$dry_run" -eq 0 ]]; then
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [[ "$branch" != "main" ]]; then
    echo "Error: Current branch is '$branch'. Switch to 'main' before cutting a release (or pass --skip-bump)." >&2
    exit 1
  fi
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "Error: Working tree is not clean. Commit or stash changes before running one-click release." >&2
    git status --short >&2
    exit 1
  fi
  git fetch origin main --tags --quiet || true
  if git rev-parse -q --verify "refs/tags/${next_tag}" >/dev/null; then
    echo "Error: Tag ${next_tag} already exists." >&2
    exit 1
  fi
fi

last_tag="$(git describe --tags --abbrev=0 --match 'v*' 2>/dev/null || echo "")"
echo "[oneclick-release] Current version: v${current_version} -> Target: ${next_tag} (since ${last_tag:-initial})"

generate_release_content() {
  node --input-type=module - "$next_version" "$next_tag" "$today" "$last_tag" "$custom_summary" "$dry_run" <<'JS'
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { CJK_PATTERN } from "./scripts/check-commit-msg.mjs";

const [version, tag, today, lastTag, customSummary, dryRunFlag] = process.argv.slice(2);
const dryRun = dryRunFlag === "1";

if (customSummary && CJK_PATTERN.test(customSummary)) {
  console.error("Error: --summary must be written in English (repo release-notes check rejects CJK).");
  process.exit(1);
}

const range = lastTag ? `${lastTag}..HEAD` : "HEAD";
const rawLog = execFileSync("git", ["log", "--no-merges", "--pretty=format:%s", range], { encoding: "utf8" }).trim();
const subjects = rawLog
  ? rawLog
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .filter((s) => s && !/^chore\(release\):/iu.test(s) && !CJK_PATTERN.test(s))
  : [];

const added = [];
const fixed = [];
for (const line of subjects) {
  const m = /^(feat|perf|fix|refactor|docs|chore|build|ci|test)(?:\(([^)]+)\))?!?:\s*(.+)$/u.exec(line);
  if (!m) {
    fixed.push(line);
    continue;
  }
  const [, kind, scope, desc] = m;
  const label = scope ? `**${scope}**: ${desc}` : desc;
  if (kind === "feat" || kind === "perf") added.push(label);
  else fixed.push(label);
}

const dedup = (arr) => [...new Set(arr)];
const addedItems = dedup(added);
const fixedItems = dedup(fixed);
const defaultSummary =
  customSummary ||
  (subjects.length > 0
    ? subjects.slice(0, 3).join("; ")
    : `Maintenance and stability improvements for ELO ${tag}.`);

const highlightSentence = customSummary
  ? `ELO ${tag} ${customSummary.replace(/\.$/, "")}.`
  : `ELO ${tag} includes the latest performance, stability, and workflow improvements from main (${defaultSummary.replace(/\.$/, "")}).`;

const notesLines = [`# ELO ${tag}`, "", "## Highlights", "", highlightSentence];
if (addedItems.length > 0) {
  notesLines.push("", "## Added & Improved", "");
  for (const item of addedItems) notesLines.push(`- ${item}`);
}
if (fixedItems.length > 0) {
  notesLines.push("", "## Fixed", "");
  for (const item of fixedItems) notesLines.push(`- ${item}`);
}
if (addedItems.length === 0 && fixedItems.length === 0) {
  notesLines.push("", "## Fixed", "", `- Maintenance updates since ${lastTag || "previous release"}.`);
}
const notesBody = `${notesLines.join("\n")}\n`;

const notesPath = `docs/releases/${tag}.md`;
if (dryRun) {
  console.log("--- DRY RUN: Generated Release Notes ---");
  console.log(notesBody);
  console.log("--- DRY RUN COMPLETE (no files modified) ---");
  process.exit(0);
}

if (!existsSync(notesPath)) {
  writeFileSync(notesPath, notesBody, "utf8");
  console.log(`[oneclick-release] Created ${notesPath}`);
} else {
  console.log(`[oneclick-release] Keeping existing ${notesPath}`);
}

const readmePath = "docs/releases/README.md";
const readme = readFileSync(readmePath, "utf8");
if (!readme.includes(`[${tag}](${tag}.md)`)) {
  const tableHeader = "| Version | Highlights |\n| --- | --- |\n";
  const idx = readme.indexOf(tableHeader);
  if (idx === -1) {
    console.error(`Error: Could not locate release table header in ${readmePath}`);
    process.exit(1);
  }
  const safeHighlight = defaultSummary.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
  const row = `| [${tag}](${tag}.md) | ${safeHighlight} |\n`;
  const updatedReadme = readme.slice(0, idx + tableHeader.length) + row + readme.slice(idx + tableHeader.length);
  writeFileSync(readmePath, updatedReadme, "utf8");
  console.log(`[oneclick-release] Updated ${readmePath}`);
}

const changelogPath = "CHANGELOG.md";
const changelog = readFileSync(changelogPath, "utf8");
if (!changelog.includes(`## [${version}]`)) {
  const marker = "## [Unreleased]\n";
  const idx = changelog.indexOf(marker);
  if (idx === -1) {
    console.error(`Error: Could not locate '## [Unreleased]' in ${changelogPath}`);
    process.exit(1);
  }
  const section = [`## [${version}] - ${today}`];
  if (addedItems.length > 0) {
    section.push("", "### Added", "");
    for (const item of addedItems) section.push(`- ${item}`);
  }
  if (fixedItems.length > 0) {
    section.push("", "### Fixed", "");
    for (const item of fixedItems) section.push(`- ${item}`);
  }
  if (addedItems.length === 0 && fixedItems.length === 0) {
    section.push("", "### Fixed", "", `- Maintenance updates since ${lastTag || "previous release"}.`);
  }
  const block = `\n${section.join("\n")}\n`;
  const updatedChangelog = changelog.slice(0, idx + marker.length) + block + changelog.slice(idx + marker.length);
  writeFileSync(changelogPath, updatedChangelog, "utf8");
  console.log(`[oneclick-release] Updated ${changelogPath}`);
}
JS
}

if [[ "$skip_bump" -eq 0 ]]; then
  generate_release_content
  if [[ "$dry_run" -eq 1 ]]; then
    exit 0
  fi

  npm version --no-git-tag-version "$next_version"
  git add package.json package-lock.json CHANGELOG.md docs/releases/README.md "docs/releases/${next_tag}.md"
  git commit -m "chore(release): prepare ELO ${next_version}"
  echo "[oneclick-release] Pushing main to origin..."
  maybe_unset_slow_proxy
  git push origin main
elif [[ "$dry_run" -eq 1 ]]; then
  echo "[oneclick-release] Dry run (--skip-bump): would run the ${publish_mode} pipeline for ${next_tag}"
  exit 0
fi

maybe_unset_slow_proxy
ensure_gh_token

echo "[oneclick-release] Starting signed macOS release pipeline for ${next_tag} (mode=${publish_mode})..."
unset ELO_SKIP_TESTS
if [[ "$skip_tests" -eq 1 ]]; then
  export ELO_SKIP_TESTS=1
elif [[ "$publish_mode" == local ]]; then
  export ELO_RUN_TESTS=1
fi
caffeinate -i bash scripts/release-mac.sh "$publish_mode"

if [[ "$publish_mode" != "never" && "$publish_mode" != local ]]; then
  read -r owner repo < <(node -p 'const { owner, repo } = require("./package.json").build.publish; owner + " " + repo')
  target_repo="${MOSHI_RELEASE_OWNER:-$owner}/${MOSHI_RELEASE_REPO:-$repo}"
  echo "[oneclick-release] Verified GitHub Release:"
  gh release view "$next_tag" --repo "$target_repo" --json tagName,isDraft,isPrerelease,publishedAt,url,assets \
    --jq '{tagName,isDraft,isPrerelease,publishedAt,url,assets:[.assets[]|{name,state,size}]}'
fi
