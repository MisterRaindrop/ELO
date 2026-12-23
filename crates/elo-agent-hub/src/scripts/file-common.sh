set -eu
login_path=${PATH-}
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin
export PATH
export LC_ALL=C
case "${HOME-}" in
  /*) home=$HOME ;;
  *) exit 1 ;;
esac
case "$home" in
  *'
'*|*"$(printf '\r')"*) exit 1 ;;
esac
[ -d "$home" ] || exit 1
while [ "${home%/}" != "$home" ] && [ "$home" != / ]; do home=${home%/}; done

physical_path() (
  [ "$2" -lt 40 ] || exit 1
  if [ -L "$1" ] || [ -e "$1" ]; then
    if readlink -fn "$1" 2>/dev/null; then exit 0; fi
  fi
  if [ -L "$1" ]; then
    # Plain readlink emits a newline. Preserve any newlines in the destination itself.
    newline='
'
    link=$(readlink "$1" && printf '.') || exit 1
    link=${link%.}
    link=${link%"$newline"}
    case "$link" in /*) ;; *) link="${1%/*}/$link" ;; esac
    physical_path "$link" "$(($2 + 1))"
  elif [ -d "$1" ]; then
    CDPATH= cd -P "$1" || exit 1
    printf '%s' "$PWD"
  else
    parent=${1%/*}
    name=${1##*/}
    resolved=$(physical_path "${parent:-/}" "$2" && printf '.') || exit 1
    resolved=${resolved%.}
    case "$name" in
      ''|.) printf '%s' "$resolved" ;;
      ..) grandparent=${resolved%/*}; printf '%s' "${grandparent:-/}" ;;
      *) printf '%s/%s' "${resolved%/}" "$name" ;;
    esac
  fi
)

enclosing_repo() (
  dir=${1%/*}
  dir=${dir:-/}
  while :; do
    marker="${dir%/}/.git"
    if [ -e "$marker" ] || [ -L "$marker" ]; then
      printf '%s' "$dir"
      exit 0
    fi
    if [ "$dir" = / ]; then exit 1; fi
    dir=${dir%/*}
    dir=${dir:-/}
  done
)

sha256_file() (
  if command -v sha256sum >/dev/null 2>&1; then
    output=$(sha256sum < "$1") || exit 1
    printf '%s' "${output%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    output=$(shasum -a 256 < "$1") || exit 1
    printf '%s' "${output%% *}"
  else
    output=$(openssl dgst -sha256 < "$1") || exit 1
    printf '%s' "${output##* }"
  fi
)

encode() (
  data=$(base64) || exit 1
  printf '%s' "$data" | tr -d '\r\n'
)
