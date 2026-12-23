set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin
export PATH
export LC_ALL=C
unset CDPATH TAR_OPTIONS GZIP
case "${HOME-}" in /*) home=$HOME ;; *) exit 1 ;; esac
case "$home" in *'
'*|*"$(printf '\r')"*) exit 1 ;; esac
[ -d "$home" ] || exit 1
while [ "${home%/}" != "$home" ] && [ "$home" != / ]; do home=${home%/}; done
canonical_root="${home%/}/.agents/skills"
claude_root="${home%/}/.claude/skills"
agy_root="${home%/}/.gemini/config/skills"
moshi="${home%/}/.moshi"
assets_dir=$moshi/hub-assets
receipt=$assets_dir/skills-receipt.json
platform=$(uname -s)

encode() (
  encoded=$(base64) || exit 1
  printf '%s' "$encoded" | tr -d '\r\n'
)
sha256_stdin() (
  if command -v sha256sum >/dev/null 2>&1; then
    output=$(sha256sum) || exit 1
    printf '%s' "${output%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    output=$(shasum -a 256) || exit 1
    printf '%s' "${output%% *}"
  else
    output=$(openssl dgst -sha256) || exit 1
    printf '%s' "${output##* }"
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
    parent=${1%/*}
    resolved=$(physical_dir "${parent:-/}" && printf '.') || exit 1
    resolved=${resolved%.}
    printf '%s/%s' "${resolved%/}" "${1##*/}"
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
    file) [ "$(wc -c < "$receipt")" -le 4194304 ] && sha256_stdin < "$receipt" ;;
    missing) printf missing ;;
    *) printf unsafe ;;
  esac
}
