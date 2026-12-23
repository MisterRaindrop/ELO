snapshot() (
  path="${home%/}/$1"
  detected=0
  directory=$2
  if [ "$2" = agy ]; then
    directory=gemini/antigravity-cli
    if [ -f "$home/.gemini/config/mcp_config.json" ]; then detected=1; fi
  fi
  if [ -d "${home%/}/.$directory" ] || PATH="$PATH${login_path:+:$login_path}" command -v "$2" >/dev/null 2>&1; then detected=1; fi
  if [ "$2" = opencode ] && { [ -e "$path"c ] || [ -L "$path"c ]; }; then path=$path'c'; fi
  target=$(physical_path "$path" 0 && printf '.') || target=
  target=${target%.}
  path64=$(printf '%s' "$target" | encode)
  hash=error data= exists=0
  if [ -n "$target" ] && [ ! -L "$target" ]; then
    if [ -e "$target" ]; then exists=1; fi
    if [ "$mode" = instructions ] && repo=$(enclosing_repo "$target" && printf '.'); then
      hash=blocked
      data=$(printf '%s' "${repo%.}" | encode)
    elif [ -f "$target" ]; then
      if [ "$(wc -c < "$target")" -gt 4194304 ] || ! hash=$(sha256_file "$target") || ! data=$(encode < "$target"); then hash=error; data=; fi
    elif [ "$exists" = 0 ]; then
      hash=missing
    fi
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$path64" "$hash" "$data" "$exists" "$detected" "$(printf '%s' "${path#"${home%/}/"}" | encode)"
)

mode=$1
shift
printf '%s\n' MOSHI_AGENT_FILE_V1 "$(printf '%s' "$home" | encode)"
while [ "$#" -ge 2 ]; do snapshot "$1" "$2"; shift 2; done
printf '%s\n' MOSHI_AGENT_FILE_END
