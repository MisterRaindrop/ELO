import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { excludedSkillComponent, isIgnoredSkillPath } from "./skill-tree-filter";
import { preservedOwnership, remoteReceiptSchema, type RemoteReceipt, type RemoteReceiptEntry } from "./skill-receipt";
import type { HostRecord } from "../../shared/contracts";
import type { LocalSkillAssetStatus, SkillSyncState } from "../../shared/settings/agent-hub-channels";
import type { RemoteCommandRunner } from "../remote";
import { remotePathPreamble } from "../remote-environment";
import { isSkillSlug, isSkillTreePath, managedSkillLimits, type LocalSkillAsset, type SkillTree } from "./skill-catalog";

export const REMOTE_SKILL_MAX_BYTES = managedSkillLimits.bytes;
export const REMOTE_SKILL_MAX_FILES = managedSkillLimits.files;

const tarBlockSize = 512;
const digestPattern = /^[a-f0-9]{64}$/u;

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function tarHeader(path: string, size: number, directory: boolean): Buffer {
  const header = Buffer.alloc(tarBlockSize);
  const write = (value: string, offset: number) => header.write(value, offset);
  const octal = (value: number, width: number, offset: number) => write(value.toString(8).padStart(width - 1, "0"), offset);

  let name = path;
  if (Buffer.byteLength(name) > 100) {
    let split = path.lastIndexOf("/");
    while (split > 0 && Buffer.byteLength(path.slice(0, split)) > 155) split = path.lastIndexOf("/", split - 1);
    if (split < 1 || Buffer.byteLength(path.slice(split + 1)) > 100) {
      throw new Error(`Skill path cannot be represented in ustar: ${path}`);
    }
    write(path.slice(0, split), 345);
    name = path.slice(split + 1);
  }
  write(name, 0);
  octal(directory ? 0o755 : 0o644, 8, 100);
  octal(0, 8, 108);
  octal(0, 8, 116);
  octal(size, 12, 124);
  octal(0, 12, 136);
  header.fill(0x20, 148, 156);
  write(directory ? "5" : "0", 156);
  write("ustar\0" + "00", 257);
  octal(header.reduce((sum, byte) => sum + byte, 0), 7, 148);
  header[154] = 0;
  return header;
}

export function packSkillTarGz(files: SkillTree): Buffer {
  const paths = Object.keys(files).filter(path => {
    if (!isSkillTreePath(path)) throw new Error("Invalid remote skill path");
    return !isIgnoredSkillPath(path);
  }).sort();
  if (!paths.includes("SKILL.md")) throw new Error("Skill must contain SKILL.md");
  if (paths.length > REMOTE_SKILL_MAX_FILES) throw new Error("Skill exceeds the remote file limit");

  const parents = new Set<string>();
  let total = 0;
  for (const path of paths) {
    const encoded = Buffer.from(path);
    if (encoded.toString() !== path || encoded.length > 255) {
      throw new Error(`Invalid remote skill path: ${path}`);
    }
    total += files[path].byteLength;
    if (total > REMOTE_SKILL_MAX_BYTES) throw new Error("Skill exceeds the remote byte limit");
    for (let split = path.lastIndexOf("/"); split > 0; split = path.lastIndexOf("/", split - 1)) {
      const parent = path.slice(0, split);
      if (Object.hasOwn(files, parent)) throw new Error(`Skill file is also a directory: ${parent}`);
      parents.add(parent);
    }
  }

  const blocks = [...parents].sort().map((path) => tarHeader(path, 0, true));
  for (const path of paths) {
    const content = Buffer.from(files[path]);
    blocks.push(tarHeader(path, content.length, false), content);
    const padding = (tarBlockSize - content.length % tarBlockSize) % tarBlockSize;
    if (padding) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(2 * tarBlockSize));
  const archive = gzipSync(Buffer.concat(blocks));
  // The gzip OS byte is informational and can vary with the zlib build.
  archive[9] = 255;
  return archive;
}

export interface RemoteSkillInstallerOptions {
  runner: RemoteCommandRunner;
  profile: string;
  writeEnabled?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RemoteSkillActionResult {
  ok: boolean;
  message?: string;
  needsConfirmation?: boolean;
  confirmationReason?: "modified" | "kb_entry_skill";
  previewSnippet?: string;
}

function shell(parts: TemplateStringsArray, ...values: (string | number)[]): string {
  return String.raw(parts, ...values).replaceAll("\\${", "${");
}

const preamble = shell`set -eu
login_path=$PATH
${remotePathPreamble}
export LC_ALL=C
unset CDPATH TAR_OPTIONS GZIP
case "\${HOME-}" in /*) home=$HOME ;; *) exit 1 ;; esac
[ -d "$home" ] || exit 1
while [ "\${home%/}" != "$home" ] && [ "$home" != / ]; do home=\${home%/}; done
canonical_root="\${home%/}/.agents/skills"
claude_root="\${home%/}/.claude/skills"
agy_root="\${home%/}/.gemini/config/skills"
moshi="\${home%/}/.moshi"
assets_dir=$moshi/hub-assets
receipt=$assets_dir/skills-receipt.json
platform=$(uname -s)
agy_detected=no
if [ -d "$home/.gemini/antigravity-cli" ] || [ -f "$home/.gemini/config/mcp_config.json" ] ||
    PATH="$PATH:$login_path" command -v agy >/dev/null 2>&1; then agy_detected=yes; fi

encode() (
  encoded=$(base64) || exit 1
  printf '%s' "$encoded" | tr -d '\r\n'
)
sha256_stdin() (
  if command -v sha256sum >/dev/null 2>&1; then
    output=$(sha256sum) || exit 1
    printf '%s' "\${output%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    output=$(shasum -a 256) || exit 1
    printf '%s' "\${output%% *}"
  else
    output=$(openssl dgst -sha256) || exit 1
    printf '%s' "\${output##* }"
  fi
)
kind() {
  if [ -L "$1" ]; then printf link
  elif [ -d "$1" ]; then printf dir
  elif [ -f "$1" ]; then printf file
  elif [ -e "$1" ]; then printf special
  else printf missing
  fi
}
identity() {
  if [ "$platform" = Linux ]; then stat -c '%d:%i' "$1"; else stat -f '%d:%i' "$1"; fi
}
# Resolve existing symlinks in parent directories and preserve a missing suffix.
physical_dir() (
  if [ -d "$1" ]; then
    cd -P "$1" && printf '%s' "$PWD"
  else
    [ "$(kind "$1")" = missing ] || exit 1
    parent=\${1%/*}
    resolved=$(physical_dir "\${parent:-/}" && printf '.') || exit 1
    resolved=\${resolved%.}
    printf '%s/%s' "\${resolved%/}" "\${1##*/}"
  fi
)
receipt_kind() {
  if [ -L "$moshi" ] || [ -L "$assets_dir" ] ||
      { [ -e "$moshi" ] && [ ! -d "$moshi" ]; } ||
      { [ -e "$assets_dir" ] && [ ! -d "$assets_dir" ]; }; then
    printf unsafe
  else
    kind "$receipt"
  fi
}
receipt_hash() {
  case "$(receipt_kind)" in
    file) sha256_stdin < "$receipt" ;;
    missing) printf missing ;;
    *) printf unsafe ;;
  esac
}
`;

// UTF-8 byte order matches JS's UTF-16 order except for U+E000 through U+FFFF.
// Move their UTF-8 lead bytes (EE, EF) after the supplementary range (F0-F4).
const treeDigest = shell`
tree_digest() (
  cd -P "$1" || exit 1
  strict=$2
  invalid=$(find . -name '.?*' -prune -o \( ! -type f ! -type d \) -print) || exit 1
  [ -z "$invalid" ] || exit 1
  if [ "$strict" = yes ]; then
    [ -f SKILL.md ] || exit 1
    unsafe=$(find . \( -name '.?*' -o -perm -4000 -o -perm -2000 -o \( -type f -links +1 \) \) -print) || exit 1
    [ -z "$unsafe" ] || exit 1
  fi

  # Pass names as argv until we have ruled out embedded newlines.
  paths=$(find . -name '.?*' -prune -o -exec sh -c '
    for path do
      case "$path" in *"
"*) exit 1 ;; esac
      if [ "$path" != . ]; then
        if [ -f "$path" ]; then kind=f; else kind=d; fi
        printf "%s%s\n" "$kind" "\${path#./}"
      fi
    done
  ' sh {} +) || exit 1
  keys=$(printf '%s\n' "$paths" | awk -v strict="$strict" '
    BEGIN { ee = sprintf("%c", 238); ef = sprintf("%c", 239); f5 = sprintf("%c", 245); f6 = sprintf("%c", 246) }
    NF {
      path = substr($0, 2)
      parts = split(tolower(path), segments, "/")
      excluded = 0
      for (i = 1; i <= parts; i++) if (segments[i] ~ /${excludedSkillComponent.source}/) excluded = 1
      if (excluded) {
        if (strict == "yes") exit 1
        next
      }
      if (path ~ /[\001-\037:\\]/) exit 1
      if (substr($0, 1, 1) == "f") {
        if (++file_count > ${REMOTE_SKILL_MAX_FILES}) exit 1
        key = path
        gsub(ee, f5, key)
        gsub(ef, f6, key)
        print key "\t" path
      }
    }
  ') || exit 1
  sorted=$(printf '%s\n' "$keys" | sort) || exit 1
  tab=$(printf '\t')
  hashes=$(printf '%s\n' "$sorted" | (
    count=0 total=0
    while IFS= read -r row; do
      [ -n "$row" ] || continue
      rel=\${row#*"$tab"}
      [ ! -L "./$rel" ] && [ -f "./$rel" ] || exit 1
      if [ "$strict" = yes ] || [ "$strict" = inspect ]; then
        size=$(wc -c < "./$rel") || exit 1
        total=$((total + size))
        count=$((count + 1))
        [ "$total" -le ${REMOTE_SKILL_MAX_BYTES} ] && [ "$count" -le ${REMOTE_SKILL_MAX_FILES} ] || exit 1
      fi
      fhash=$(sha256_stdin < "./$rel") || exit 1
      printf '%s\t%s\n' "$rel" "$fhash"
    done
  )) || exit 1
  printf '%s\n' "$hashes" | while IFS="$tab" read -r rel fhash; do
    [ -z "$rel" ] || printf '%s\000%s' "$rel" "$fhash"
  done | sha256_stdin
)

# Keep all physical destinations and leaf identities in the compare-and-swap snapshot.
destinations() {
  cdir=$(physical_dir "$canonical_root" && printf '.') || return 1
  ldir=$(physical_dir "$claude_root" && printf '.') || return 1
  adir=$(physical_dir "$agy_root" && printf '.') || return 1
  adir=\${adir%.}
  apath="\${adir%/}/$1"
  cdir=\${cdir%.}
  # A path-free receipt must never authorize replacing a redirected canonical tree.
  [ "$cdir" = "$(physical_dir "$home")/.agents/skills" ] || return 1
  ldir=\${ldir%.}
  cpath="\${cdir%/}/$1"
  lpath="\${ldir%/}/$1"
  ledger=$(physical_dir "$assets_dir" && printf '.') || return 1
  ledger=\${ledger%.}
  case "$cpath/" in "$ledger/"*|"$lpath/"*) return 1 ;; esac
  case "$lpath/" in "$ledger/"*|"$cpath/"*) return 1 ;; esac
  case "$ledger/" in "$cpath/"*|"$lpath/"*) return 1 ;; esac
  case "$apath/" in "$ledger/"*|"$cpath/"*|"$lpath/"*) return 1 ;; esac
  for other in "$ledger" "$cpath" "$lpath"; do
    case "$other/" in "$apath/"*) return 1 ;; esac
  done
  link_mode=relative
  if [ -L "$claude_root" ] || [ -L "\${claude_root%/*}" ]; then link_mode=absolute; fi
}
snapshot() (
  destinations "$1" || { printf unsafe; exit 0; }
  ckind=$(kind "$cpath")
  lkind=$(kind "$lpath")
  cid= lid= digest= target= resolves=no
  if [ "$ckind" != missing ]; then cid=$(identity "$cpath") || exit 1; fi
  if [ "$lkind" != missing ]; then lid=$(identity "$lpath") || exit 1; fi
  if [ "$ckind" = dir ]; then digest=$(tree_digest "$cpath" inspect) || digest=invalid; fi
  if [ "$lkind" = link ]; then
    target=$(readlink -n "$lpath" && printf '.') || exit 1
    target=$(printf '%s' "\${target%.}" | encode) || exit 1
    if [ "$ckind" = dir ] && [ "$(physical_dir "$lpath" && printf '.')" = "$cpath." ]; then resolves=yes; fi
  fi
  akind=$(kind "$apath")
  aid= atarget= aresolves=no
  if [ "$akind" != missing ]; then aid=$(identity "$apath") || exit 1; fi
  if [ "$akind" = link ]; then
    atarget=$(readlink -n "$apath" && printf '.') || exit 1
    atarget=$(printf '%s' "\${atarget%.}" | encode) || exit 1
    if [ "$ckind" = dir ] && [ "$(physical_dir "$apath" && printf '.')" = "$cpath." ]; then aresolves=yes; fi
  fi
  c64=$(printf '%s' "$cpath" | encode)
  l64=$(printf '%s' "$lpath" | encode)
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s' \
    "$c64" "$l64" "$ckind" "$lkind" "$digest" "$cid" "$lid" "$target" "$resolves" "$link_mode"
  printf '\t%s\t%s\t%s\t%s\t%s\t%s' "$(printf '%s' "$apath" | encode)" "$akind" "$aid" "$atarget" "$aresolves" "$agy_detected"
)
`;

const inspectScript = preamble + treeDigest + shell`
hash=$(receipt_hash) || hash=unsafe
data=
if [ "$hash" != missing ] && [ "$hash" != unsafe ]; then
  data=$(encode < "$receipt") || hash=unsafe
fi
printf '%s\n' MOSHI_SKILLS_V1 "$(printf '%s' "$home" | encode)" "$hash" "$data"
for slug do
  snapshot "$slug"
  printf '\n'
done
printf '%s\n' MOSHI_SKILLS_END
`;

const changeScript = preamble + treeDigest + shell`
umask 077
operation=$1
slug=$2
expected_home=$3
before_receipt=$4
expected_snapshot=$5
after_receipt=$6
expected_archive=$7
expected_digest=$8
keep_tree=$9

fail() { printf '%s\n' "$1"; exit 0; }
conflict() { fail MOSHI_SKILLS_CONFLICT; }
bad_archive() { fail MOSHI_SKILLS_BAD_ARCHIVE; }
matches() {
  [ "$(receipt_hash)" = "$before_receipt" ] &&
    [ "$(snapshot "$slug")" = "$expected_snapshot" ]
}
private_dir() {
  [ ! -L "$1" ] || return 1
  if [ ! -d "$1" ]; then mkdir -m 700 "$1" 2>/dev/null || [ -d "$1" ] || return 1; fi
  [ ! -L "$1" ] && chmod 700 "$1"
}
exists() { [ -e "$1" ] || [ -L "$1" ]; }
move_new() {
  ! exists "$2" || return 1
  if [ "$platform" = Linux ]; then mv -nT "$1" "$2" || return 1
  else mv -nh "$1" "$2" || return 1
  fi
  ! exists "$1"
}

[ "$home" = "$expected_home" ] && [ "$(receipt_hash)" = "$before_receipt" ] || conflict
private_dir "$moshi"
private_dir "$assets_dir"

lock=$assets_dir/.skills.lock
lockdir= work= staging= cbackup= lbackup= abackup= receipt_tmp=
new_cid= new_lid= new_aid= publishing=no committed=no

cleanup() {
  code=$?
  trap - 0
  trap '' HUP INT TERM
  set +e
  # A signal can arrive after the receipt rename and before the next shell command.
  if [ "$publishing" = yes ] && ! exists "$receipt_tmp" && [ "$(receipt_hash)" = "$after_receipt" ]; then
    committed=yes
  fi
  if [ "$committed" = no ]; then
    if [ -n "$new_aid" ] && [ "$(identity "$apath" 2>/dev/null)" = "$new_aid" ]; then rm -f "$apath"; fi
    if [ -n "$new_lid" ] && [ "$(identity "$lpath" 2>/dev/null)" = "$new_lid" ]; then rm -f "$lpath"; fi
    if [ -n "$new_cid" ] && [ "$(identity "$cpath" 2>/dev/null)" = "$new_cid" ]; then rm -rf "$cpath"; fi
    if [ -n "$cbackup" ] && exists "$cbackup/old"; then
      move_new "$cbackup/old" "$cpath" || { printf 'Skill backup retained at %s\n' "$cbackup" >&2; cbackup=; }
    fi
    if [ -n "$abackup" ] && exists "$abackup/old"; then
      move_new "$abackup/old" "$apath" || { printf 'Skill backup retained at %s\n' "$abackup" >&2; abackup=; }
    fi
    if [ -n "$lbackup" ] && exists "$lbackup/old"; then
      move_new "$lbackup/old" "$lpath" || { printf 'Skill backup retained at %s\n' "$lbackup" >&2; lbackup=; }
    fi
  fi
  for temporary in "$staging" "$cbackup" "$lbackup" "$abackup" "$work"; do
    if [ -n "$temporary" ]; then rm -rf "$temporary"; fi
  done
  if [ -n "$lockdir" ]; then rmdir "$lockdir"; fi
  exit "$code"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM

if command -v flock >/dev/null 2>&1; then
  if ! exists "$lock"; then (set -C; : > "$lock") 2>/dev/null || [ -f "$lock" ]; fi
  [ "$(kind "$lock")" = file ] || conflict
  exec 9< "$lock"
  flock -x -w 5 9 || conflict
else
  tries=0
  until mkdir -m 700 "$lock" 2>/dev/null; do
    [ "$(kind "$lock")" = dir ] && [ "$tries" -lt 5 ] || conflict
    tries=$((tries + 1))
    sleep 1
  done
  lockdir=$lock
fi
matches || conflict
destinations "$slug" || conflict

if [ "$operation" = install ]; then
  mkdir -p "$canonical_root" "$claude_root"
  if [ "$agy_detected" = yes ]; then mkdir -p "$agy_root"; fi
fi
work=$(mktemp -d "$assets_dir/.skills-work-XXXXXXXX")
receipt_tmp=$work/receipt
IFS= read -r next_receipt || exit 1
printf '%s\n' "$next_receipt" > "$receipt_tmp"
chmod 600 "$receipt_tmp"
[ "$(sha256_stdin < "$receipt_tmp")" = "$after_receipt" ] || exit 1

if [ "$operation" = install ]; then
  staging=$(mktemp -d "\${cdir%/}/.staging-$$-XXXXXXXX")
  chmod 700 "$staging"
  cat > "$work/base64"
  archive=$work/skill.tar.gz
  if ! base64 -d < "$work/base64" > "$archive" 2>/dev/null; then
    openssl base64 -d -A < "$work/base64" > "$archive" || bad_archive
  fi
  # Authenticate the packer's ustar headers and paths before letting tar extract any data.
  [ "$(sha256_stdin < "$archive")" = "$expected_archive" ] || bad_archive
  names=$(tar -tzf "$archive") || bad_archive
  printf '%s\n' "$names" | awk '
    $0 == "" || $0 ~ /^\// || $0 ~ /(^|\/)\.\.?($|\/)/ { exit 1 }
  ' || bad_archive
  listing=$(tar -tvzf "$archive") || bad_archive
  printf '%s\n' "$listing" | awk '
    substr($0, 1, 1) !~ /^[-d]$/ || substr($0, 1, 10) ~ /[sS]/ { exit 1 }
  ' || bad_archive
  tar -xzf - -C "$staging" < "$archive" || bad_archive
  [ "$(tree_digest "$staging" yes)" = "$expected_digest" ] || bad_archive
fi

change_placements() {
ckind=$(kind "$cpath")
lkind=$(kind "$lpath")
if [ "$ckind" = dir ]; then
  cid=$(identity "$cpath")
fi
if [ "$ckind" = dir ] && [ "$keep_tree" != yes ]; then
  cbackup=$(mktemp -d "\${cdir%/}/.skills-backup-XXXXXXXX")
fi
akind=$(kind "$apath")
if [ "$akind" = link ]; then aid=$(identity "$apath"); fi
if { [ "$operation" = install ] && [ "$agy_detected" = yes ]; } || [ "$akind" = link ]; then
  abackup=$(mktemp -d "\${adir%/}/.skills-backup-XXXXXXXX")
fi
if [ "$lkind" = link ]; then lid=$(identity "$lpath"); fi
if [ "$operation" = install ] || [ "$lkind" = link ]; then
  lbackup=$(mktemp -d "\${ldir%/}/.skills-backup-XXXXXXXX")
fi
if [ "$operation" = install ]; then
  target=../../.agents/skills/$slug
  if [ "$link_mode" = absolute ]; then target=$cpath; fi
  ln -s "$target" "$lbackup/new"
  if [ -n "$abackup" ]; then ln -s "$cpath" "$abackup/new"; fi
fi

# Recheck ownership evidence immediately before moving aside the original entries.
matches || conflict
if [ "$akind" = link ]; then
  move_new "$apath" "$abackup/old"
  [ "$(identity "$abackup/old")" = "$aid" ] || conflict
fi
if [ "$lkind" = link ]; then
  move_new "$lpath" "$lbackup/old"
  [ "$(identity "$lbackup/old")" = "$lid" ] || conflict
fi
if [ "$ckind" = dir ] && [ "$keep_tree" != yes ]; then
  move_new "$cpath" "$cbackup/old"
  [ "$(identity "$cbackup/old")" = "$cid" ] || conflict
fi

if [ "$operation" = install ]; then
  new_lid=$(identity "$lbackup/new")
  if [ "$keep_tree" = yes ]; then
    [ "$(tree_digest "$cpath" inspect)" = "$expected_digest" ] || conflict
    expected_cid=$cid
  else
    new_cid=$(identity "$staging")
    move_new "$staging" "$cpath"
    expected_cid=$new_cid
  fi
  move_new "$lbackup/new" "$lpath"
  if [ -n "$abackup" ]; then
    new_aid=$(identity "$abackup/new")
    move_new "$abackup/new" "$apath"
    [ "$(identity "$apath")" = "$new_aid" ] &&
      [ "$(physical_dir "$agy_root/$slug" && printf '.')" = "$cpath." ] || conflict
  fi
  [ "$(identity "$cpath")" = "$expected_cid" ] && [ "$(identity "$lpath")" = "$new_lid" ] &&
    [ "$(physical_dir "$canonical_root/$slug" && printf '.')" = "$cpath." ] &&
    [ "$(physical_dir "$claude_root/$slug" && printf '.')" = "$cpath." ] || conflict
else
  ! exists "$cpath" && ! exists "$lpath" && ! exists "$apath" || conflict
fi

}
if [ "$operation" = record ]; then matches || conflict; else change_placements; fi
[ "$(receipt_hash)" = "$before_receipt" ] || conflict
publishing=yes
if [ "$platform" = Linux ]; then mv -fT "$receipt_tmp" "$receipt"
else mv -fh "$receipt_tmp" "$receipt"
fi
! exists "$receipt_tmp" && [ "$(receipt_hash)" = "$after_receipt" ] || conflict
committed=yes
printf '%s\n' MOSHI_SKILLS_OK
`;

type EntryKind = "missing" | "link" | "dir" | "file" | "special";

interface PlacementSnapshot {
  canonicalPath: string;
  claudePath: string;
  agyPath: string;
  agyKind: EntryKind;
  agyTarget: Buffer;
  agyResolves: boolean;
  agyDetected: boolean;
  canonicalKind: EntryKind;
  claudeKind: EntryKind;
  digest: string;
  claudeTarget: Buffer;
  claudeResolves: boolean;
  linkMode: "relative" | "absolute";
}

interface RemoteSnapshot {
  remoteHome: string;
  receiptHash: string;
  receipt?: RemoteReceipt;
  placements: Map<string, { line: string; snapshot?: PlacementSnapshot }>;
}

interface Inspection {
  state: SkillSyncState;
  detail?: string;
  entry?: RemoteReceiptEntry;
  preexisting?: boolean;
  canonicalOk?: boolean;
  claudeOk?: boolean;
  agyOk?: boolean;
}

const receiptError = "无法安全读取远端 Skill 回执。";
const placementError = "远端 Skill 安装路径不安全或已发生变化。";
const modifiedDetail = "远端 Skill 内容已被修改或缺失。";

function decodeBase64(text: string): Buffer {
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw new Error("Invalid remote skill encoding");
  return bytes;
}

function decodePath(text: string): string {
  const path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decodeBase64(text));
  if (!path.startsWith("/") || path.includes("\0")) throw new Error("Invalid remote skill path");
  return path;
}

function isEntryKind(value: string): value is EntryKind {
  return value === "missing" || value === "link" || value === "dir" || value === "file" || value === "special";
}

function parsePlacement(line: string): PlacementSnapshot | undefined {
  if (line === "unsafe") return undefined;
  const [canonical, claude, canonicalKind, claudeKind, digest, , , target, resolves, linkMode, agy, agyKind, , agyTarget, agyResolves, agyDetected, ...extra] = line.split("\t");
  if (extra.length || !["yes", "no"].includes(agyDetected) || !isEntryKind(agyKind) || !["yes", "no"].includes(agyResolves) || !isEntryKind(canonicalKind) || !isEntryKind(claudeKind) ||
      (linkMode !== "relative" && linkMode !== "absolute") || (resolves !== "yes" && resolves !== "no")) {
    throw new Error("Invalid remote skill placement response");
  }
  return {
    canonicalPath: decodePath(canonical),
    claudePath: decodePath(claude),
    agyDetected: agyDetected === "yes", agyPath: decodePath(agy), agyKind, agyTarget: decodeBase64(agyTarget), agyResolves: agyResolves === "yes",
    canonicalKind, claudeKind, digest,
    claudeTarget: decodeBase64(target),
    claudeResolves: resolves === "yes",
    linkMode,
  };
}

async function runScript(
  host: HostRecord, options: RemoteSkillInstallerOptions, script: string, args: readonly string[], stdin?: string,
): Promise<string> {
  const result = await options.runner.run(host, ["sh", "-c", script, "moshi-remote-skills", ...args], {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 30_000, stdin,
  });
  if (result.exitCode !== 0) throw new Error("Remote skill command failed");
  return result.stdout;
}

async function readRemoteSnapshot(
  host: HostRecord, slugs: readonly string[], options: RemoteSkillInstallerOptions,
): Promise<RemoteSnapshot> {
  const stdout = await runScript(host, options, inspectScript, slugs);
  const lines = stdout.split("\n");
  const start = lines.lastIndexOf("MOSHI_SKILLS_V1");
  if (start < 0 || lines[start + 4 + slugs.length] !== "MOSHI_SKILLS_END") {
    throw new Error("Invalid remote skill inspection response");
  }
  const remoteHome = decodePath(lines[start + 1]);
  const receiptHash = lines[start + 2];
  let receipt: RemoteReceipt | undefined;
  if (receiptHash === "missing" && lines[start + 3] === "") {
    receipt = { schemaVersion: 1, profiles: {} };
  } else if (digestPattern.test(receiptHash)) {
    try {
      const bytes = decodeBase64(lines[start + 3]);
      if (sha256(bytes) === receiptHash) receipt = remoteReceiptSchema.parse(JSON.parse(bytes.toString("utf8")));
    } catch {
      // An unreadable or changed receipt must not be treated as an empty ledger.
    }
  }
  const placements = new Map(slugs.map((slug, index) => {
    const line = lines[start + 4 + index];
    return [slug, { line, snapshot: parsePlacement(line) }];
  }));
  return { remoteHome, receiptHash, receipt, placements };
}

function evaluate(
  slug: string, remote: RemoteSnapshot, profile: string, asset?: LocalSkillAsset,
): Inspection {
  const conflict = (detail: string): Inspection => ({ state: "conflict", detail });
  if (!isSkillSlug(slug)) return conflict("Skill 名称无效。");
  if (!remote.receipt) return conflict(receiptError);
  const placement = remote.placements.get(slug)?.snapshot;
  if (!placement) return conflict(placementError);

  const { canonicalKind, claudeKind, canonicalPath, agyKind } = placement;
  const owners = Object.entries(remote.receipt.profiles).filter(([, entries]) => Object.hasOwn(entries, slug));
  if (owners.length > 1) return conflict("多个 Moshi profile 声明了同一个远端 Skill。");
  const [owner] = owners;
  if (owner && owner[0] !== profile) return conflict("此远端 Skill 属于另一个 Moshi profile。");
  const entry = owner?.[1][slug];
  if (entry && asset && entry.sourceKind !== asset.source.kind) return conflict(placementError);
  if (canonicalKind !== "missing" && canonicalKind !== "dir") return conflict(placementError);
  const occupied = canonicalKind !== "missing" || claudeKind !== "missing" || agyKind !== "missing";
  if (!entry && !occupied) return { state: "not_installed" };
  if (!entry || preservedOwnership(entry.sourceKind, entry.ownership)) {
    if (asset?.source.kind !== "managed" || canonicalKind !== "dir" ||
        (claudeKind !== "missing" && !placement.claudeResolves) || (agyKind !== "missing" && !placement.agyResolves)) {
      return conflict("远端已存在 Moshi 未管理的 Skill。");
    }
    const matches = placement.digest === asset.digest;
    return { preexisting: true, entry, state: matches ? (entry ? "installed" : "not_installed") : "modified",
      canonicalOk: matches, claudeOk: matches && placement.claudeResolves, agyOk: matches && placement.agyResolves,
      detail: "已保留用户原目录，强制安装将转移所有权。" };
  }
  // Re-derive the exact expected link targets from the remote snapshot, never from local provenance.
  const linkTarget = placement.linkMode === "absolute" ? canonicalPath : "../../.agents/skills/" + slug;
  if (claudeKind !== "missing" && (claudeKind !== "link" || !placement.claudeTarget.equals(Buffer.from(linkTarget)) ||
      (canonicalKind === "dir" && !placement.claudeResolves))) return conflict("Claude 的远端 Skill 链接已发生变化。");
  if (agyKind !== "missing" && (agyKind !== "link" || !placement.agyTarget.equals(Buffer.from(canonicalPath)) ||
      (canonicalKind === "dir" && !placement.agyResolves))) return conflict("Antigravity 的远端 Skill 链接已发生变化。");
  // A pull from this host can already have promoted the edits to the hub.
  const canonicalOk = placement.digest === entry.contentDigest ||
    (asset?.source.kind === "managed" && placement.digest === asset.digest);
  const claudeOk = placement.claudeResolves && canonicalOk;
  const agyOk = placement.agyResolves && canonicalOk;
  const result = { entry, canonicalOk, claudeOk, agyOk };
  if (!canonicalOk) return { ...result, state: "modified", detail: modifiedDetail };
  if (!claudeOk || (placement.agyDetected && !agyOk) || (asset && asset.digest !== entry.contentDigest)) {
    return { ...result, state: "update_available", ...(!claudeOk ? { detail: "Claude 的远端 Skill 链接需要修复。" } : {}) };
  }
  return { ...result, state: "installed" };
}

export async function inspectRemoteSkills(
  host: HostRecord, assets: readonly LocalSkillAsset[], options: RemoteSkillInstallerOptions,
): Promise<{ remoteHome: string; skills: LocalSkillAssetStatus[] }> {
  const slugs = [...new Set(assets.map(({ slug }) => slug).filter(isSkillSlug))];
  const remote = await readRemoteSnapshot(host, slugs, options);
  const root = remote.remoteHome.replace(/\/$/u, "");
  const skills = assets.map((asset): LocalSkillAssetStatus => {
    const { slug, name, nameEn, description, descriptionEn, source, requiresTools, remoteSupported, previewSnippet, proposedBy, digest } = asset;
    const placement = remote.placements.get(slug)?.snapshot;
    const { state, detail, entry, canonicalOk, claudeOk, agyOk } = evaluate(slug, remote, options.profile, asset);
    return {
      slug, name, nameEn, description, descriptionEn, source, requiresTools, remoteSupported, state, detail,
      needsWritePermission: !!asset.requiresWrite && !options.writeEnabled,
      installedAt: entry?.installedAt, previewSnippet, proposedBy, digest,
      scope: asset.scope, hostIds: asset.hostIds, upstream: asset.upstream,
      placements: isSkillSlug(slug) ? [
        { agent: "canonical", path: `${root}/.agents/skills/${slug}`, mode: "canonical", ok: !!canonicalOk },
        { agent: "claude", path: `${root}/.claude/skills/${slug}`, mode: "symlink", ok: !!claudeOk },
        ...(placement?.agyDetected || agyOk ? [{ agent: "agy" as const, path: `${root}/.gemini/config/skills/${slug}`, mode: "symlink" as const, ok: !!agyOk }] : []),
      ] : [],
    };
  });
  return { remoteHome: remote.remoteHome, skills };
}

function rejectChange(inspection: Inspection, force?: boolean): RemoteSkillActionResult | undefined {
  if (inspection.state === "conflict") return { ok: false, message: inspection.detail };
  if (inspection.state === "modified" && !force) {
    return { ok: false, needsConfirmation: true, confirmationReason: "modified", message: inspection.detail };
  }
}

async function commit(
  host: HostRecord, options: RemoteSkillInstallerOptions, remote: RemoteSnapshot, slug: string,
  install?: { entry: RemoteReceiptEntry; archive?: Buffer }, preserve = false,
): Promise<RemoteSkillActionResult> {
  const profiles = remote.receipt!.profiles;
  const profile = Object.hasOwn(profiles, options.profile) ? { ...profiles[options.profile] } : {};
  if (install) profile[slug] = install.entry;
  else delete profile[slug];
  const receipt = JSON.stringify({ schemaVersion: 1, profiles: { ...profiles, [options.profile]: profile } }) + "\n";
  const archive = install?.archive;
  const keepTree = install?.entry.sourceKind === "managed" && install.entry.ownership !== "adopted_with_consent" &&
    remote.placements.get(slug)?.snapshot?.digest === install.entry.contentDigest;
  const stdout = await runScript(host, options, changeScript, [
    preserve ? "record" : install ? "install" : "uninstall", slug, remote.remoteHome, remote.receiptHash, remote.placements.get(slug)!.line,
    sha256(receipt), archive ? sha256(archive) : "", install?.entry.contentDigest ?? "",
    keepTree ? "yes" : "no",
  ], receipt + (archive ? archive.toString("base64") + "\n" : ""));
  switch (stdout.trimEnd().split("\n").at(-1)) {
    case "MOSHI_SKILLS_OK": return { ok: true };
    case "MOSHI_SKILLS_CONFLICT": return { ok: false, message: "远端 Skill 或回执在操作期间发生变化，请重试。" };
    case "MOSHI_SKILLS_BAD_ARCHIVE": return { ok: false, message: "远端 Skill 安装包未通过完整性校验。" };
    default: throw new Error("Invalid remote skill commit response");
  }
}

export async function installRemoteSkill(
  host: HostRecord, asset: LocalSkillAsset,
  options: RemoteSkillInstallerOptions & { force?: boolean; confirmKbEntry?: boolean },
): Promise<RemoteSkillActionResult> {
  if (asset.source.kind === "kb-entry" && !options.confirmKbEntry) {
    return {
      ok: false, needsConfirmation: true, confirmationReason: "kb_entry_skill", previewSnippet: asset.previewSnippet,
      message: "自定义知识库 Skill 分发到远程主机前需要确认内容。",
    };
  }
  const { slug } = asset;
  if (!isSkillSlug(slug) || !asset.remoteSupported) return { ok: false, message: "此 Skill 不支持分发到远端。" };
  try {
    const remote = await readRemoteSnapshot(host, [slug], options);
    const inspection = evaluate(slug, remote, options.profile, asset);
    const rejection = rejectChange(inspection, options.force);
    if (rejection) return rejection;
    if (inspection.state === "installed" && !(inspection.preexisting && options.force)) return { ok: true };
    const preserve = !!inspection.preexisting && !options.force;
    const entry: RemoteReceiptEntry = {
      ownership: preserve ? "preexisting" : inspection.preexisting ? "adopted_with_consent" : inspection.entry?.ownership ?? "created",
      sourceKind: asset.source.kind, contentDigest: asset.digest, installedAt: new Date().toISOString(),
    };
    const archive = preserve ? undefined : packSkillTarGz(asset.files);
    return await commit(host, options, remote, slug, { entry, archive }, preserve);
  } catch {
    return { ok: false, message: "无法安装远端 Skill，请检查文件、SSH 连接和远端权限。" };
  }
}

export async function uninstallRemoteSkill(
  host: HostRecord, slug: string, options: RemoteSkillInstallerOptions & { force?: boolean; managedOnly?: boolean },
): Promise<RemoteSkillActionResult> {
  if (!isSkillSlug(slug)) return { ok: false, message: "Skill 名称无效。" };
  try {
    const remote = await readRemoteSnapshot(host, [slug], options);
    const entry = remote.receipt?.profiles[options.profile]?.[slug];
    if (entry && preservedOwnership(entry.sourceKind, entry.ownership)) {
      if (options.managedOnly && entry.sourceKind !== "managed") return { ok: true };
      return await commit(host, options, remote, slug, undefined, true);
    }
    if (options.managedOnly && remote.receipt && entry?.sourceKind !== "managed") {
      return { ok: true };
    }
    const inspection = evaluate(slug, remote, options.profile);
    const rejection = rejectChange(inspection, options.force);
    if (rejection) return rejection;
    if (!inspection.entry || remote.placements.get(slug)?.snapshot?.canonicalKind !== "dir") {
      return { ok: false, message: "远端缺少已登记的 Skill 目录。" };
    }
    return await commit(host, options, remote, slug);
  } catch {
    return { ok: false, message: "无法卸载远端 Skill，请检查 SSH 连接和远端权限。" };
  }
}
