set -eu
umask 077
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin
export PATH
home=${HOME%/}
[ -n "$home" ] || home=/
[ "$home" = "$1" ] && [ -d "$home" ] || exit 1
profile=$2
case "$profile" in ''|.|..|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*) exit 1 ;; esac
[ -f "$3" ] && [ -x "$3" ] || exit 1
moshi=${home%/}/.moshi
bin=$moshi/bin
for dir in "$moshi" "$bin"; do
    [ ! -L "$dir" ] || exit 1
    [ -d "$dir" ] || mkdir -m 700 "$dir"
    [ ! -L "$dir" ] && [ -O "$dir" ] || exit 1
    chmod 700 "$dir"
done

runtime=$bin/mcp-stdio-runtime.$profile.env
wrapper=$bin/moshi-mcp-stdio
for file in "$runtime" "$wrapper"; do
    [ ! -L "$file" ] && { [ ! -e "$file" ] || [ -f "$file" ]; } || exit 1
done
temporary=$(mktemp -d "$bin/.shim-XXXXXXXX")
trap 'rm -rf "$temporary"' 0
trap 'exit 1' HUP INT TERM
printf '%s' "$4" > "$temporary/runtime"
printf '%s' "$5" > "$temporary/wrapper"
chmod 700 "$temporary/wrapper"
if [ "$(uname -s)" = Linux ]; then
    mv -fT "$temporary/runtime" "$runtime"
    mv -fT "$temporary/wrapper" "$wrapper"
else
    mv -fh "$temporary/runtime" "$runtime"
    mv -fh "$temporary/wrapper" "$wrapper"
fi
printf 'MOSHI_MCP_SHIM_V1\n%s\nMOSHI_MCP_SHIM_END\n' "$home"
