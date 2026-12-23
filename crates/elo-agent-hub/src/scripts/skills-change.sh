umask 077
operation=$1
slug=$2
expected_home=$3
before_receipt=$4
expected_snapshot=$5
after_receipt=$6
expected_archive=$7
expected_digest=$8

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
  mkdir -p "$canonical_root" "$claude_root" "$agy_root"
fi
work=$(mktemp -d "$assets_dir/.skills-work-XXXXXXXX")
receipt_tmp=$work/receipt
IFS= read -r next_receipt || exit 1
printf '%s\n' "$next_receipt" > "$receipt_tmp"
chmod 600 "$receipt_tmp"
[ "$(sha256_stdin < "$receipt_tmp")" = "$after_receipt" ] || exit 1

if [ "$operation" = install ]; then
  staging=$(mktemp -d "${cdir%/}/.staging-$$-XXXXXXXX")
  chmod 700 "$staging"
  cat > "$work/base64"
  archive=$work/skill.tar
  if ! base64 -d < "$work/base64" > "$archive" 2>/dev/null; then
    base64 -D < "$work/base64" > "$archive" 2>/dev/null || bad_archive
  fi
  # Authenticate the packer's ustar headers and paths before letting tar extract any data.
  [ "$(sha256_stdin < "$archive")" = "$expected_archive" ] || bad_archive
  names=$(tar -tf "$archive") || bad_archive
  printf '%s\n' "$names" | awk '
    $0 == "" || $0 ~ /^\// || $0 ~ /(^|\/)\.\.?($|\/)/ { exit 1 }
  ' || bad_archive
  listing=$(tar -tvf "$archive") || bad_archive
  printf '%s\n' "$listing" | awk '
    substr($0, 1, 1) !~ /^[-d]$/ || substr($0, 1, 10) ~ /[sS]/ { exit 1 }
  ' || bad_archive
  tar -xf - -C "$staging" < "$archive" || bad_archive
  [ "$(tree_digest "$staging" yes)" = "$expected_digest" ] || bad_archive
fi

change_placements() {
ckind=$(kind "$cpath")
lkind=$(kind "$lpath")
if [ "$ckind" = dir ]; then
  cid=$(identity "$cpath")
  cbackup=$(mktemp -d "${cdir%/}/.skills-backup-XXXXXXXX")
fi
akind=$(kind "$apath")
if [ "$akind" = link ]; then aid=$(identity "$apath"); fi
if [ "$operation" = install ] || [ "$akind" = link ]; then
  abackup=$(mktemp -d "${adir%/}/.skills-backup-XXXXXXXX")
fi
if [ "$lkind" = link ]; then lid=$(identity "$lpath"); fi
if [ "$operation" = install ] || [ "$lkind" = link ]; then
  lbackup=$(mktemp -d "${ldir%/}/.skills-backup-XXXXXXXX")
fi
if [ "$operation" = install ]; then
  target=../../.agents/skills/$slug
  if [ "$link_mode" = absolute ]; then target=$cpath; fi
  ln -s "$target" "$lbackup/new"
  ln -s "$cpath" "$abackup/new"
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
if [ "$ckind" = dir ]; then
  move_new "$cpath" "$cbackup/old"
  [ "$(identity "$cbackup/old")" = "$cid" ] || conflict
fi

if [ "$operation" = install ]; then
  new_cid=$(identity "$staging")
  new_aid=$(identity "$abackup/new")
  new_lid=$(identity "$lbackup/new")
  move_new "$staging" "$cpath"
  move_new "$lbackup/new" "$lpath"
  move_new "$abackup/new" "$apath"
  [ "$(identity "$apath")" = "$new_aid" ] &&
    [ "$(physical_dir "$agy_root/$slug" && printf '.')" = "$cpath." ] || conflict
  [ "$(identity "$cpath")" = "$new_cid" ] && [ "$(identity "$lpath")" = "$new_lid" ] &&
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
