#!/bin/sh
set -eu

invalid() { printf '%s\n' 'Invalid Moshi MCP profile or runtime pointer' >&2; exit 1; }
[ "$#" -eq 2 ] && [ "$1" = --profile ] || invalid
profile=$2
case "$profile" in ''|.|..|*[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*) invalid ;; esac
case "$0" in */*) bin=${0%/*} ;; *) bin=${HOME%/}/.moshi/bin ;; esac
runtime=$bin/mcp-stdio-runtime.$profile.env
[ -f "$runtime" ] && [ ! -L "$runtime" ] && [ -r "$runtime" ] || invalid

daemon= endpoint= cache= mode= legacy_engine= legacy_entry= legacy_proxy=
while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
        MOSHI_MCP_EXEC=*) daemon=${line#*=} ;;
        MOSHI_MCP_ENDPOINT=*) endpoint=${line#*=} ;;
        MOSHI_MCP_CACHE=*) cache=${line#*=} ;;
        MOSHI_MCP_MODE=*) mode=${line#*=} ;;
        MOSHI_MCP_ENGINE=*) legacy_engine=${line#*=} ;;
        MOSHI_MCP_ENTRY=*) legacy_entry=${line#*=} ;;
        MOSHI_MCP_PROXY_DIR=*) legacy_proxy=${line#*=} ;;
        *) invalid ;;
    esac
done < "$runtime"

# Accept per-profile runtime pointers already published for a Rust remote daemon.
if [ -n "$legacy_engine" ]; then
    [ "$legacy_engine" = rust ] && [ -z "$legacy_entry" ] || invalid
    if [ -z "$mode" ]; then mode=remote; endpoint=$legacy_proxy; fi
fi
for path in "$daemon" "$endpoint" "$cache"; do
    case "$path" in /*) ;; *) invalid ;; esac
done
case "$mode" in
    local) flag=--socket ;;
    remote) flag=--proxy-dir ;;
    *) invalid ;;
esac
exec "$daemon" mcp-stdio "$flag" "$endpoint" --cache "$cache" --profile "$profile" --mode "$mode"
