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
        printf "%s%s\n" "$kind" "${path#./}"
      fi
    done
  ' sh {} +) || exit 1
  keys=$(printf '%s\n' "$paths" | awk -v strict="$strict" '
    BEGIN { ee = sprintf("%c", 238); ef = sprintf("%c", 239); f5 = sprintf("%c", 245); f6 = sprintf("%c", 246) }
    NF {
      path = substr($0, 2)
      parts = split(tolower(path), segments, "/")
      excluded = 0
      for (i = 1; i <= parts; i++) if (segments[i] ~ /(^[.]|^node_modules$|[.](pem|key|p12|pfx|jks)$|^id_(rsa|ed25519)|credentials|secret)/) excluded = 1
      if (excluded) {
        if (strict == "yes") exit 1
        next
      }
      if (path ~ /[\001-\037:\\]/) exit 1
      if (substr($0, 1, 1) == "f") {
        if (++file_count > 200) exit 1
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
      rel=${row#*"$tab"}
      [ ! -L "./$rel" ] && [ -f "./$rel" ] || exit 1
      if [ "$strict" = yes ] || [ "$strict" = inspect ]; then
        size=$(wc -c < "./$rel") || exit 1
        total=$((total + size))
        count=$((count + 1))
        [ "$total" -le 10485760 ] && [ "$count" -le 200 ] || exit 1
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
  adir=${adir%.}
  apath="${adir%/}/$1"
  cdir=${cdir%.}
  # Do not let a redirected parent transfer ownership to another canonical tree.
  [ "$cdir" = "$(physical_dir "$home")/.agents/skills" ] || return 1
  ldir=${ldir%.}
  cpath="${cdir%/}/$1"
  lpath="${ldir%/}/$1"
  ledger=$(physical_dir "$assets_dir" && printf '.') || return 1
  ledger=${ledger%.}
  case "$cpath/" in "$ledger/"*|"$lpath/"*) return 1 ;; esac
  case "$lpath/" in "$ledger/"*|"$cpath/"*) return 1 ;; esac
  case "$ledger/" in "$cpath/"*|"$lpath/"*) return 1 ;; esac
  case "$apath/" in "$ledger/"*|"$cpath/"*|"$lpath/"*) return 1 ;; esac
  for other in "$ledger" "$cpath" "$lpath"; do
    case "$other/" in "$apath/"*) return 1 ;; esac
  done
  link_mode=relative
  if [ -L "$claude_root" ] || [ -L "${claude_root%/*}" ]; then link_mode=absolute; fi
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
    target=$(printf '%s' "${target%.}" | encode) || exit 1
    if [ "$ckind" = dir ] && [ "$(physical_dir "$lpath" && printf '.')" = "$cpath." ]; then resolves=yes; fi
  fi
  akind=$(kind "$apath")
  aid= atarget= aresolves=no
  if [ "$akind" != missing ]; then aid=$(identity "$apath") || exit 1; fi
  if [ "$akind" = link ]; then
    atarget=$(readlink -n "$apath" && printf '.') || exit 1
    atarget=$(printf '%s' "${atarget%.}" | encode) || exit 1
    if [ "$ckind" = dir ] && [ "$(physical_dir "$apath" && printf '.')" = "$cpath." ]; then aresolves=yes; fi
  fi
  c64=$(printf '%s' "$cpath" | encode)
  l64=$(printf '%s' "$lpath" | encode)
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s' \
    "$c64" "$l64" "$ckind" "$lkind" "$digest" "$cid" "$lid" "$target" "$resolves" "$link_mode"
  printf '\t%s\t%s\t%s\t%s\t%s' "$(printf '%s' "$apath" | encode)" "$akind" "$aid" "$atarget" "$aresolves"
)
