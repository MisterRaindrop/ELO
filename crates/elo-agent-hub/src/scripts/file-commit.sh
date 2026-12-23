umask 077
path="${home%/}/$1"
expected_target=$2
before_hash=$3
after_hash=$4
mode=$6

conflict() { printf '%s\n' MOSHI_AGENT_FILE_CONFLICT; exit 0; }
check_destination() {
  target=$(physical_path "$path" 0 && printf '.') || conflict
  target=${target%.}
  [ "$target" = "$expected_target" ] && [ ! -L "$target" ] || conflict
  if [ "$mode" = instructions ] && repo=$(enclosing_repo "$target" && printf '.'); then
    printf 'MOSHI_AGENT_FILE_BLOCKED %s\n' "$(printf '%s' "${repo%.}" | encode)"
    exit 0
  fi
}
matches() {
  check_destination
  if [ "$before_hash" = missing ]; then
    [ ! -e "$target" ] || conflict
  else
    [ -f "$target" ] && [ "$(sha256_file "$target")" = "$before_hash" ] || conflict
  fi
}

[ "$home" = "$5" ] || conflict
matches
directory=${target%/*}
directory=${directory:-/}
mkdir -p "$directory"

# Where flock is available, cooperating writers share a lock on the directory inode.
if command -v flock >/dev/null 2>&1; then
  exec 9< "$directory"
  flock -x 9
fi
matches

backup=$target.moshi-backup
backup_tmp= config_tmp=
cleanup() {
  if [ -n "$backup_tmp" ]; then rm -f "$backup_tmp"; fi
  if [ -n "$config_tmp" ]; then rm -f "$config_tmp"; fi
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
check_backup() {
  if [ -L "$backup" ] || { [ -e "$backup" ] && [ ! -f "$backup" ]; }; then
    printf '%s\n' MOSHI_AGENT_FILE_UNSAFE_BACKUP
    exit 0
  fi
}
check_backup

config_tmp=$(mktemp "$directory/.moshi-instructions.XXXXXXXX")
if printf '' | base64 -d >/dev/null 2>&1; then
  base64 -d > "$config_tmp"
else
  base64 -D > "$config_tmp"
fi
# Verify the complete decoded payload before touching the destination or backup.
[ "$(sha256_file "$config_tmp")" = "$after_hash" ] || exit 1
matches

platform=$(uname -s)
if [ "$before_hash" != missing ]; then
  if [ "${7-}" = backup ] && [ ! -f "$backup" ]; then
    backup_tmp=$(mktemp "$directory/.moshi-backup.XXXXXXXX")
    cat < "$target" > "$backup_tmp"
    chmod 600 "$backup_tmp"
    [ "$(sha256_file "$backup_tmp")" = "$before_hash" ] || conflict
    matches
    # A hard link publishes the complete backup once, even without flock.
    if [ "$platform" = Linux ]; then
      ln -T "$backup_tmp" "$backup" 2>/dev/null || { check_backup; [ -f "$backup" ]; }
    else
      ln -h "$backup_tmp" "$backup" 2>/dev/null || { check_backup; [ -f "$backup" ]; }
    fi
  fi
  if [ "$platform" = Linux ]; then
    chmod --reference="$target" "$config_tmp"
  else
    chmod "$(stat -f '%Lp' "$target")" "$config_tmp"
  fi
else
  chmod 600 "$config_tmp"
fi
check_backup
matches
# Treat the destination as a file even if another process swaps it for a directory.
if [ "$platform" = Linux ]; then mv -fT "$config_tmp" "$target"; else mv -fh "$config_tmp" "$target"; fi
printf '%s\n' MOSHI_AGENT_FILE_OK
