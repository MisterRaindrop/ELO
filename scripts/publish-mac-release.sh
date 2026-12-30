#!/usr/bin/env bash
# Run after electron-builder with the release token scoped to publishing.
set -euo pipefail

mode=publish
case "${1:-}" in
  --check-notes) mode=notes; shift ;;
  --verify-artifacts) mode=verify; shift ;;
esac
if [[ "$#" -gt 1 || ( "$mode" == verify && "$#" -ne 0 ) ]]; then
  echo "Usage: $0 [--check-notes] [notes-file] | --verify-artifacts" >&2
  exit 1
fi
notes="${1:-}"
if [[ -n "$notes" && "$notes" != /* ]]; then
  notes="$PWD/$notes"
fi

cd "$(dirname "$0")/.."

tag_pattern='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'
if [[ ! "${RELEASE_TAG:-}" =~ $tag_pattern ]]; then
  echo "Unsupported macOS release tag: ${RELEASE_TAG:-<missing>}" >&2
  exit 1
fi

if [[ "$mode" != verify ]]; then
  notes="${notes:-docs/releases/$RELEASE_TAG.md}"
  if [[ ! -f "$notes" ]]; then
    echo "Missing release notes file: $notes" >&2
    exit 1
  fi
  node --input-type=module - "$notes" <<'JS'
import { readFileSync } from 'node:fs';
import { CJK_PATTERN } from './scripts/check-commit-msg.mjs';

const path = process.argv[2];
const content = readFileSync(path, 'utf8');
if (!content.trim()) {
  console.error(`Release notes file is empty: ${path}`);
  process.exitCode = 1;
} else if (CJK_PATTERN.test(content)) {
  console.error(`Release notes must be written in English: ${path}`);
  process.exitCode = 1;
}
JS
  if [[ "$mode" == notes ]]; then exit 0; fi
fi

artifact="release/ELO-${RELEASE_TAG#v}-arm64"
assets=("$artifact.dmg" "$artifact.zip" "$artifact.dmg.blockmap" "$artifact.zip.blockmap" release/*-mac.yml)
asset_names=()
for asset in "${assets[@]}"; do
  if [[ ! -f "$asset" || ! -s "$asset" ]]; then
    echo "Missing macOS updater asset: $asset" >&2
    exit 1
  fi
  asset_names+=("${asset##*/}")
done

app_path="release/mac-arm64/ELO.app"
if [[ ! -d "$app_path" ]]; then
  echo "Missing signed macOS app: $app_path" >&2
  exit 1
fi
codesign --verify --deep --strict --verbose=2 "$app_path"
xcrun stapler validate "$app_path"
spctl --assess --verbose=3 --type execute "$app_path"
node scripts/audit-package.cjs --app "$app_path"
if [[ "$mode" == verify ]]; then exit 0; fi

case "${RELEASE_TYPE:-}" in
  draft)      draft=true;  prerelease=false ;;
  prerelease) draft=false; prerelease=true ;;
  release)    draft=false; prerelease=false ;;
  *) echo "Unknown release type: ${RELEASE_TYPE:-<missing>}" >&2; exit 1 ;;
esac

if [[ "${ELO_INSTALL_AFTER_VERIFY:-0}" == 1 ]]; then
  bash scripts/install-macos.sh
fi

checksum_tmp="$(mktemp release/.SHA256SUMS.XXXXXX)"
trap 'rm -f "$checksum_tmp"' EXIT
(
  cd release
  if [[ -x /sbin/sha256sum ]]; then
    /sbin/sha256sum "${asset_names[@]}"
  else
    shasum -a 256 "${asset_names[@]}"
  fi
) > "$checksum_tmp"
mv -f "$checksum_tmp" release/SHA256SUMS.txt
assets+=(release/SHA256SUMS.txt)

read -r owner repo < <(node -p 'const { owner, repo } = require("./package.json").build.publish; owner + " " + repo')
target_repo="${MOSHI_RELEASE_OWNER:-$owner}/${MOSHI_RELEASE_REPO:-$repo}"
commit="$(git rev-parse HEAD)"

# If the target already has this tag, make sure we built its commit. For a
# dispatch from a branch, GitHub can create the missing tag from this commit.
tag_object="$(gh api "repos/$target_repo/git/matching-refs/tags/$RELEASE_TAG" --jq \
  ".[] | select(.ref == \"refs/tags/$RELEASE_TAG\") | .object | [.type, .sha] | @tsv")"
tag_args=(--target "$commit")
if [[ -n "$tag_object" ]]; then
  read -r type sha <<< "$tag_object"
  while [[ "$type" == tag ]]; do
    read -r type sha <<< "$(gh api "repos/$target_repo/git/tags/$sha" --jq '.object | [.type, .sha] | @tsv')"
  done
  if [[ "$type" != commit || "$sha" != "$commit" ]]; then
    echo "$target_repo tag $RELEASE_TAG points to $sha, but this build is from $commit." >&2
    exit 1
  fi
  tag_args+=(--verify-tag)
elif [[ "${GITHUB_REF_TYPE:-}" == tag && "$target_repo" == "${GITHUB_REPOSITORY:-}" ]]; then
  echo "Missing source tag $RELEASE_TAG in $target_repo." >&2
  exit 1
fi

# Read both published and draft releases. A rerun can resume one draft.
# Refuse ambiguous releases instead of guessing which draft to overwrite.
matches="$(gh api --paginate "repos/$target_repo/releases?per_page=100" --jq \
  ".[] | select(.tag_name == \"$RELEASE_TAG\") | [.draft, .prerelease] | @tsv")"
if [[ "$matches" == *$'\n'* ]]; then
  echo "Multiple releases for $target_repo tag $RELEASE_TAG. Resolve the duplicates before retrying." >&2
  exit 1
fi

title_args=(--title "ELO $RELEASE_TAG")
notes_args=(--notes-file "$notes")

read -r existing_draft existing_prerelease <<< "$matches"
if [[ -z "$matches" || "$existing_draft" == true ]]; then
  if [[ -z "$matches" ]]; then
    gh release create "$RELEASE_TAG" --repo "$target_repo" --draft=true "--prerelease=$prerelease" \
      "${tag_args[@]}" "${title_args[@]}" "${notes_args[@]}"
  fi

  # Bash 3.2 lacks wait -n. Drain every upload so a retry cannot race a previous writer.
  pids=()
  for asset in "${assets[@]}"; do
    gh release upload "$RELEASE_TAG" "$asset" --repo "$target_repo" --clobber &
    pids+=("$!")
  done
  failed=0
  for i in "${!pids[@]}"; do
    if ! wait "${pids[$i]}"; then
      echo "Upload failed for ${assets[$i]}. Leaving $RELEASE_TAG in draft." >&2
      failed=1
    fi
  done
  if [[ "$failed" == 1 ]]; then exit 1; fi

  if [[ "$draft" == false ]]; then
    gh release edit "$RELEASE_TAG" --repo "$target_repo" --draft=false "--prerelease=$prerelease" \
      "${tag_args[@]}" "${title_args[@]}" "${notes_args[@]}"
  fi
  exit 0
fi

if [[ "$draft" == true || "$prerelease" != "$existing_prerelease" ]]; then
  echo "$target_repo tag $RELEASE_TAG is already published with a different release type." >&2
  exit 1
fi
uploaded="$(gh release view "$RELEASE_TAG" --repo "$target_repo" --json assets --jq '.assets[] | select(.state == "uploaded") | .name')"
for asset in "${assets[@]}"; do
  if ! grep -Fxq -- "${asset##*/}" <<< "$uploaded"; then
    echo "Published release $RELEASE_TAG is missing ${asset##*/}." >&2
    exit 1
  fi
done
echo "$target_repo tag $RELEASE_TAG is already published with all macOS updater assets."
