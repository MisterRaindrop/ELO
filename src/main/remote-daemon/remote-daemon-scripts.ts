/*
 * Ideas from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/managed-server/install/
 * (remote-versioned-install.ts, remote-install-lock-commands.ts, orcad-remote-node-runtime.ts,
 * orcad-remote-launch.ts) and src/main/node-runtime/linux-libc-probe.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * The POSIX sh scripts the remote daemon installer runs on a host, each as
 * `sh -c <script> moshi-remote-daemon <args...>` over the existing ssh runner. Moshi's runner
 * drops stdout when a command exits non-zero, so every script exits 0 once it has started and
 * reports through lines `MOSHI_RD <key> <value...>`; anything else on stdout (a chatty rc file) is
 * ignored. A handled failure is `MOSHI_RD error <code> <message>`.
 *
 * Layout under the install root (default ~/.moshi/daemon; nothing outside it is written):
 *   runtimes/<node dir>/bin/node, .verified   the uploaded Node, shared by versions
 *   versions/<installId>/                     immutable daemon directory with .engine, .version,
 *                                             .install-complete, and .runtime-node for Node
 *   run/<profile>/                            the daemon runtime directory of one Moshi profile:
 *                                             socket, token, pid, log, history, <name>.ready
 *   staging/                                  uploads and extractions in progress
 *   .install-lock/                            mkdir lock around installs, with the owner's token
 * Cut from Orca: Windows and WSL, activation records and fences, transaction logs, host-side
 * downloads, boot-id lock ownership, tombstoned garbage collection.
 */

/**
 * Shared by every script: argument $1 is the install root, as given (may start with ~/). The
 * scripts are String.raw templates, so they avoid the shell's brace expansions.
 */
const READONLY_PRELUDE = String.raw`
out() { printf 'MOSHI_RD %s\n' "$*"; }
fail() { out error "$1" "$2"; exit 0; }
root=$1
case $root in
  "~") root=$HOME ;;
  "~/"*) root="$HOME/$(printf '%s' "$root" | cut -c3-)" ;;
esac
case $root in
  /*) ;;
  *) fail bad-root "install root must be absolute or start with ~/" ;;
esac
case "/$root/" in
  */../*|*/./*) fail bad-root "install root must not contain . or .. segments" ;;
esac
home=$(printf '%s' "$HOME" | sed 's:/*$::')
case $root in
  "$home"|"$home/"|"$home/.moshi"|"$home/.moshi/"|"$home/.moshi/hooks"|"$home/.moshi/hooks/"*|"$home/.moshi/state"|"$home/.moshi/state/"*)
    fail bad-root "install root would share a directory Moshi's hooks use" ;;
esac
root=$(printf '%s' "$root" | sed 's:/*$::')
[ -L "$root" ] && fail bad-root "install root must not be a symbolic link"
# The same refusal on the physical path, once the root exists: a link above it may lead into
# a protected directory.
check_physical() {
  [ -d "$root" ] || return 0
  phys=$(cd "$root" 2>/dev/null && pwd -P) || fail bad-root "cannot enter $root"
  phome=$(cd "$home" 2>/dev/null && pwd -P) || phome=$home
  case $phys in
    /|"$phome"|"$phome/.moshi"|"$phome/.moshi/hooks"|"$phome/.moshi/hooks/"*|"$phome/.moshi/state"|"$phome/.moshi/state/"*)
      fail bad-root "install root resolves to $phys, which Moshi's hooks or the system use" ;;
  esac
}
check_physical
pid_of() { sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$1" 2>/dev/null; }
nonce_of() { sed -n 's/.*"launchNonce":"\([A-Za-z0-9._-]*\)".*/\1/p' "$1" 2>/dev/null; }
pid_alive() { [ -n "$1" ] && kill -0 "$1" 2>/dev/null; }
# The PID record and exact launch arguments identify this instance. Unreadable evidence
# must not turn a live or possibly live endpoint into a prune or replacement candidate.
daemon_state() { # <pid file> <version>
  d_pid=$(pid_of "$1"); d_nonce=$(nonce_of "$1"); d_state=unknown
  case $d_pid in ""|0|*[!0-9]*) return ;; esac
  if [ -d /proc/1 ]; then
    if [ ! -d "/proc/$d_pid" ]; then
      if ! pid_alive "$d_pid"; then d_state=dead; fi
      return
    fi
    d_args=$(tr '\000' ' ' < "/proc/$d_pid/cmdline" 2>/dev/null) || return
    if [ -z "$d_args" ] && [ "$(sed 's/^.*) //' "/proc/$d_pid/stat" 2>/dev/null | cut -d' ' -f1)" = Z ]; then
      d_state=dead; return
    fi
  else
    if ! pid_alive "$d_pid"; then d_state=dead; return; fi
    d_args=$(ps -ww -o args= -p "$d_pid" 2>/dev/null) || return
  fi
  [ -n "$d_nonce" ] && [ -n "$d_args" ] || return
  case "$d_args " in
    *"--launch-nonce $d_nonce "*"--daemon-version $2 "*|*"--daemon-version $2 "*"--launch-nonce $d_nonce "*) ;;
    *) d_state=dead; return ;;
  esac
  case $d_args in
    *"/moshi-daemon daemon "*) d_state=live; d_engine=rust ;;
    *"/daemon-entry.js "*) d_state=live; d_engine=node ;;
  esac
}
endpoint_state() { # <runtime path/name> <installId>
  if [ -f "$1.pid" ]; then daemon_state "$1.pid" "$2"
  else daemon_state "$1.ready" "$2"
  fi
}
version_of() { printf '%s' "$1" | cut -d- -f3-; }
daemon_alive() { # <pid file>
  d_name=$(basename "$1" .pid)
  daemon_state "$1" "$(version_of "$d_name")"
  [ "$d_state" = live ]
}
`;

const PRELUDE = `${READONLY_PRELUDE}\n${String.raw`
# An existing install root keeps its mode; only Moshi's subdirectories are made private.
make_root() {
  if [ ! -d "$root" ]; then
    mkdir -p "$root" 2>/dev/null && chmod 700 "$root" 2>/dev/null || return 1
  fi
  check_physical
}
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$@" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$@" | cut -d' ' -f1
  else echo none
  fi
}
`}`;

function script(body: string): string {
  return `${PRELUDE}\n${body}`;
}

const READ_HOST_FACTS = String.raw`
os=$(uname -s 2>/dev/null)
out os "$os"
out arch "$(uname -m 2>/dev/null)"
out home "$HOME"
if [ "$os" = Darwin ]; then
  out libc darwin
else
  libc=$(getconf GNU_LIBC_VERSION 2>/dev/null)
  if [ -z "$libc" ]; then libc=$(ldd --version 2>&1 | head -n 1); fi
  out libc "$libc"
fi
out root "$root"
`;

const READ_INSTALLED_VERSIONS = String.raw`
for dir in "$root"/versions/*/; do
  [ -f "$dir.install-complete" ] && out installed "$(basename "$dir")"
done
`;

/** Args: <root>. Reports host facts and existing installations without creating or changing files. */
export const PROBE_READONLY_SCRIPT = `${READONLY_PRELUDE}${READ_HOST_FACTS}${READ_INSTALLED_VERSIONS}${String.raw`
for agent in claude codex agy; do
  directory=$agent
  if [ "$agent" = agy ]; then
    directory=gemini/antigravity-cli
    if [ -f "$HOME/.gemini/config/mcp_config.json" ]; then out agent agy; continue; fi
  fi
  if [ -d "$HOME/.$directory" ] || command -v "$agent" >/dev/null 2>&1; then out agent "$agent"; fi
done
for run in "$root"/run/*; do
  [ -d "$run" ] && [ ! -L "$run" ] || continue
  profile=$(basename "$run")
  for file in "$run"/moshi-v*.pid "$run"/moshi-v*.ready; do
    [ -f "$file" ] || continue
    endpoint=$(basename "$file" | sed 's/\.[^.]*$//')
    [ "$file" = "$run/$endpoint.pid" ] || [ ! -f "$run/$endpoint.pid" ] || continue
    daemon_state "$file" "$(version_of "$endpoint")"
    if [ "$d_state" = live ]; then out running "$profile" "$endpoint" "$d_pid"; fi
  done
done
out done
`}`;

/**
 * Read-only about the system; it creates the install root and staging/ (to prove they are
 * writable and executable) and nothing else. Args: <root>.
 */
export const PROBE_SCRIPT = script(`${READ_HOST_FACTS}${String.raw`
out user "$(id -un 2>/dev/null)"
if make_root && mkdir -p "$root/staging" 2>/dev/null && chmod 700 "$root/staging" 2>/dev/null; then
  probe="$root/staging/.probe-$$"
  if printf '#!/bin/sh\necho moshi-exec-ok\n' > "$probe" 2>/dev/null; then
    out writable yes
    chmod 700 "$probe"
    if [ "$("$probe" 2>/dev/null)" = moshi-exec-ok ]; then out exec yes; else out exec no; fi
    rm -f "$probe"
  else
    out writable no
  fi
  out free-kb "$(df -Pk "$root" 2>/dev/null | awk 'NR==2 {print $4}')"
else
  out writable no
fi
for tool in tar gzip setsid nohup; do
  if command -v "$tool" >/dev/null 2>&1; then out tool "$tool"; fi
done
if [ "$(sha256_of /dev/null)" != none ]; then out tool sha256; fi
if [ "$os" = Darwin ]; then
  out kill-user-processes unset
  out linger no
else
  kup=$(grep -hs '^[[:space:]]*KillUserProcesses[[:space:]]*=' /etc/systemd/logind.conf /etc/systemd/logind.conf.d/*.conf 2>/dev/null | tail -n 1 | sed 's/.*=[[:space:]]*//')
  # What logind actually runs with, when it can be asked; else the configuration files.
  live=$(busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses 2>/dev/null)
  case $live in
    "b true") kup=yes ;;
    "b false") kup=no ;;
  esac
  [ -n "$kup" ] || kup=unset
  out kill-user-processes "$kup"
  if [ -e "/var/lib/systemd/linger/$(id -un 2>/dev/null)" ]; then out linger yes; else out linger no; fi
fi
`}${READ_INSTALLED_VERSIONS}${String.raw`
for dir in "$root"/runtimes/*/; do
  [ -f "$dir.verified" ] && out runtime "$(basename "$dir")"
done
out done
`}`);

/**
 * Args: <root> <token> <stale minutes>. Prints acquired, or busy <owner token>. The holder
 * refreshes the lock (HEARTBEAT_SCRIPT) while it works, so only a lock nobody touched for
 * <stale> minutes is taken over. Taking over renames it aside and checks that what was moved is
 * still the stale owner's: a client that lost the race to another stealer may have moved that
 * one's fresh lock, and puts it back.
 */
export const LOCK_SCRIPT = script(String.raw`
token=$2
stale=$3
lock="$root/.install-lock"
make_root || fail not-writable "cannot create $root"
take() { mkdir "$lock" 2>/dev/null && printf '%s\n' "$token" > "$lock/owner"; }
if take; then out acquired; exit 0; fi
owner=$(cat "$lock/owner" 2>/dev/null)
if [ -n "$(find "$lock" -maxdepth 0 -mmin "+$stale" 2>/dev/null)" ]; then
  aside="$root/.install-lock.stale-$token"
  if mv "$lock" "$aside" 2>/dev/null; then
    if [ "$(cat "$aside/owner" 2>/dev/null)" = "$owner" ] && [ -n "$(find "$aside" -maxdepth 0 -mmin "+$stale" 2>/dev/null)" ]; then
      rm -rf "$aside"
      if take; then out acquired stale; exit 0; fi
    else
      mv "$aside" "$lock" 2>/dev/null || rm -rf "$aside"
    fi
  fi
fi
out busy "$(cat "$lock/owner" 2>/dev/null)"
`);

/** Args: <root> <token>. Refreshes the lock's age while this token holds it. */
export const HEARTBEAT_SCRIPT = script(String.raw`
lock="$root/.install-lock"
if [ "$(cat "$lock/owner" 2>/dev/null)" = "$2" ]; then touch "$lock"; out held; else out lost; fi
`);

/** Args: <root> <token>. Removes the lock only while it is still this token's. */
export const UNLOCK_SCRIPT = script(String.raw`
token=$2
lock="$root/.install-lock"
if [ "$(cat "$lock/owner" 2>/dev/null)" = "$token" ]; then rm -rf "$lock"; out released; else out not-owner; fi
rm -rf "$root/staging/$token" "$root/staging/$token".*
`);

/** Args: <root> <node dir name> <node executable sha256> <installId> <archive sha256> <engine>. */
export const STATUS_SCRIPT = script(String.raw`
runtime="$root/runtimes/$2"
if [ "$6" = rust ] || { [ -x "$runtime/bin/node" ] && [ "$(cat "$runtime/.verified" 2>/dev/null)" = "$3" ]; }; then
  out runtime ready
else
  out runtime missing
fi
version="$root/versions/$4"
if [ "$(cat "$version/.install-complete" 2>/dev/null)" = "$5" ]; then out version ready; else out version missing; fi
`);

/**
 * Args: <root> <token> <uploaded tarball> <tarball sha256> <node dir name> <executable sha256>
 * <node version>. Verifies the upload, unpacks it, checks the executable's hash and that it runs
 * and reports the pinned version (this catches a noexec mount and an unusable libc), then moves it
 * into runtimes/ and marks it verified. Run under the install lock.
 */
export const INSTALL_RUNTIME_SCRIPT = script(String.raw`
token=$2; tarball=$3; want=$4; name=$5; exe_sha=$6; node_version=$7
case $name in */*|.*|"") fail bad-artifact "bad node directory name" ;; esac
got=$(sha256_of "$tarball")
[ "$got" = "$want" ] || { rm -f "$tarball"; fail checksum-mismatch "node archive sha256 $got, expected $want"; }
work="$root/staging/$token.node"
rm -rf "$work"; mkdir -p "$work" || fail not-writable "cannot create $work"
tar -xzf "$tarball" -C "$work" 2>/dev/null || { rm -rf "$work" "$tarball"; fail unpack-failed "cannot unpack the node archive"; }
rm -f "$tarball"
node="$work/$name/bin/node"
[ "$(sha256_of "$node")" = "$exe_sha" ] || { rm -rf "$work"; fail checksum-mismatch "node executable hash differs"; }
ran=$("$node" --version 2>&1)
[ "$ran" = "v$node_version" ] || { rm -rf "$work"; fail node-failed "node does not run here: $(printf '%s' "$ran" | head -c 300 | tr '\n' ' ')"; }
mkdir -p "$root/runtimes" || fail not-writable "cannot create $root/runtimes"
target="$root/runtimes/$name"
if [ -e "$target" ]; then
  mv "$target" "$root/staging/$token.old-runtime" && rm -rf "$root/staging/$token.old-runtime"
fi
mv "$work/$name" "$target" || { rm -rf "$work"; fail not-writable "cannot move the runtime into place"; }
rm -rf "$work"
printf '%s\n' "$exe_sha" > "$target/.verified"
out installed runtime
`);

/**
 * Args: <root> <token> <archive> <archive sha256> <installId> <node dir or empty> <engine>
 * <entrypoint sha256 or empty for v1> <app version>. Verify before publishing the complete
 * directory under the install lock. A ready installation may still be serving terminals.
 */
export const INSTALL_VERSION_SCRIPT = script(String.raw`
token=$2; tarball=$3; want=$4; version=$5; runtime=$6; engine=$7; exe_sha=$8; app_version=$9
case $version in */*|.*|"") fail bad-artifact "bad version" ;; esac
case $engine in node|rust) ;; *) fail bad-artifact "bad daemon engine" ;; esac
if [ "$engine" = node ]; then
  case $runtime in */*|.*|"") fail bad-artifact "bad node directory name" ;; esac
  node="$root/runtimes/$runtime/bin/node"
  [ -x "$node" ] || fail runtime-missing "node runtime $runtime is not installed"
fi
target="$root/versions/$version"
if [ -f "$target/.install-complete" ]; then
  rm -f "$tarball"
  if [ "$(cat "$target/.install-complete")" = "$want" ]; then out installed version; exit 0; fi
  fail version-conflict "version $version is already installed from a different build"
fi
got=$(sha256_of "$tarball")
[ "$got" = "$want" ] || { rm -f "$tarball"; fail checksum-mismatch "daemon archive sha256 $got, expected $want"; }
work="$root/staging/$token.daemon"
rm -rf "$work"; mkdir -p "$work" || fail not-writable "cannot create $work"
tar -xzf "$tarball" -C "$work" 2>/dev/null || { rm -rf "$work" "$tarball"; fail unpack-failed "cannot unpack the daemon archive"; }
rm -f "$tarball"
if [ "$engine" = node ]; then
  for file in daemon-entry.js moshi-pane.js package.json node_modules/node-pty/package.json node_modules/node-pty/build/Release/pty.node; do
    [ -f "$work/$file" ] || fail bad-artifact "daemon archive has no $file"
  done
  if [ -n "$exe_sha" ] && [ "$(sha256_of "$work/daemon-entry.js")" != "$exe_sha" ]; then
    fail checksum-mismatch "daemon entrypoint hash differs"
  fi
  loaded=$("$node" -e 'require(process.argv[1]); console.log("pty-ok")' "$work/node_modules/node-pty" 2>&1)
  [ "$loaded" = pty-ok ] || fail pty-failed "node-pty does not load here: $(printf '%s' "$loaded" | head -c 300 | tr '\n' ' ')"
  printf '%s\n' "$runtime" > "$work/.runtime-node" || fail not-writable "cannot record runtime"
else
  [ -x "$work/moshi-daemon" ] || fail bad-artifact "daemon archive has no executable moshi-daemon"
  [ "$(sha256_of "$work/moshi-daemon")" = "$exe_sha" ] || fail checksum-mismatch "daemon executable hash differs"
  "$work/moshi-daemon" version >/dev/null 2>&1 || fail executable-failed "moshi-daemon does not run here"
fi
printf '%s\n' "$version" > "$work/.version" && printf '%s\n' "$engine" > "$work/.engine" &&
  printf '%s\n' "$app_version" > "$work/.app-version" &&
  printf '%s\n' "$want" > "$work/.install-complete" || fail not-writable "cannot record installation"
mkdir -p "$root/versions" || fail not-writable "cannot create $root/versions"
if [ -e "$target" ]; then
  mv "$target" "$root/staging/$token.old-version" && rm -rf "$root/staging/$token.old-version"
fi
mv "$work" "$target" || { rm -rf "$work"; fail not-writable "cannot move the version into place"; }
out installed version
`);

/**
 * Args: <root> <token> <version> <profile> <endpoint name> <timeout s> <app version> [--relay-only] [NAME=value...]. Starts
 * the version's daemon for one profile, detached from the ssh session (setsid when present, all
 * descriptors redirected, SIGHUP ignored by the daemon), and waits for its ready line. A daemon
 * of this version that already serves the profile wins the endpoint: the new one exits and the
 * running one's ready line (kept in <name>.ready) is reported. Other versions' daemons are not
 * touched: they keep their terminals (DESIGN.md stage 3, decision 3).
 */
export const START_SCRIPT = script(String.raw`
token=$2; version=$3; profile=$4; name=$5; timeout=$6; app_version=$7
shift 7
relay_only=no
if [ "$1" = --relay-only ]; then relay_only=yes; shift; fi
case $profile in */*|.*|"") fail bad-profile "bad profile" ;; esac
dir="$root/versions/$version"
[ -f "$dir/.install-complete" ] || fail not-installed "version $version is not installed"
# Backfill installations published by clients that only recorded the opaque install ID.
if [ ! -f "$dir/.app-version" ]; then
  printf '%s\n' "$app_version" > "$dir/.app-version-$token" &&
    mv -f "$dir/.app-version-$token" "$dir/.app-version" || fail not-writable "cannot record app version"
fi
engine=$(cat "$dir/.engine" 2>/dev/null)
case $engine in
  rust)
    [ -x "$dir/moshi-daemon" ] || fail not-installed "the executable of $version is missing"
    set -- "$@" "$dir/moshi-daemon" daemon
    ;;
  node|"")
    node="$root/runtimes/$(cat "$dir/.runtime-node" 2>/dev/null)/bin/node"
    [ -x "$node" ] || fail runtime-missing "the node runtime of $version is missing"
    set -- "$@" "$node" --max-semi-space-size=4 "$dir/daemon-entry.js"
    ;;
  *) fail not-installed "unknown engine for $version" ;;
esac
run="$root/run/$profile"
mkdir -p "$run" && chmod 700 "$root/run" "$run" || fail not-writable "cannot create $run"
ready_file="$run/$name.ready"
report_running() {
  if daemon_alive "$run/$name.pid" && [ "$(pid_of "$ready_file")" = "$d_pid" ] &&
    [ "$(nonce_of "$ready_file")" = "$d_nonce" ]; then
    out running "$(grep -m 1 '^MOSHI_DAEMON_READY ' "$ready_file" | sed 's/^MOSHI_DAEMON_READY //')"
    exit 0
  fi
}
launch="$run/.launch-$token.out"
cd "$run" || fail not-writable "cannot enter $run"
if command -v setsid >/dev/null 2>&1; then detach=setsid; else detach=nohup; fi
report_running
set -- "$@" --runtime-dir "$run" --daemon-version "$version" --launch-nonce "$token" --ready stdout
if [ "$relay_only" = yes ]; then set -- "$@" --relay-only --no-restore; fi
$detach env "$@" > "$launch" 2>&1 < /dev/null &
child=$!
waited=0
limit=$((timeout * 10))
while [ "$waited" -lt "$limit" ]; do
  if grep -q '^MOSHI_DAEMON_READY ' "$launch" 2>/dev/null; then
    mv -f "$launch" "$ready_file"
    out started "$(grep -m 1 '^MOSHI_DAEMON_READY ' "$ready_file" | sed 's/^MOSHI_DAEMON_READY //')"
    exit 0
  fi
  if grep -q '^MOSHI_DAEMON_UNAVAILABLE ' "$launch" 2>/dev/null || ! kill -0 "$child" 2>/dev/null; then
    sleep 0.2
    if grep -q '^MOSHI_DAEMON_UNAVAILABLE ' "$launch" 2>/dev/null; then
      rm -f "$launch"
      report_running
      fail occupied "another daemon holds the endpoint $name"
    fi
    tail_text=$(tail -c 600 "$launch" 2>/dev/null | tr '\n' ' ')
    rm -f "$launch"
    fail start-failed "daemon exited during startup: $tail_text"
  fi
  sleep 0.1
  waited=$((waited + 1))
done
kill -TERM "$child" 2>/dev/null
tail_text=$(tail -c 600 "$launch" 2>/dev/null | tr '\n' ' ')
rm -f "$launch"
fail start-timeout "daemon was not ready after $timeout s: $tail_text"
`);

/**
 * Args: <root> <profile> <endpoint name> <grace s>. SIGTERM to the daemon in the pid file (only
 * when its command line matches this Node or Rust daemon), SIGKILL after the grace period.
 */
export const STOP_SCRIPT = script(String.raw`
profile=$2; name=$3; grace=$4
case $profile in */*|.*|"") fail bad-profile "bad profile" ;; esac
run="$root/run/$profile"
pid=$(pid_of "$run/$name.pid")
if ! pid_alive "$pid"; then out not-running; exit 0; fi
daemon_alive "$run/$name.pid" || fail not-a-daemon "pid $pid is not the daemon its pid file names"
kill -TERM "$pid" 2>/dev/null
waited=0
while pid_alive "$pid" && [ "$waited" -lt $((grace * 10)) ]; do sleep 0.1; waited=$((waited + 1)); done
if pid_alive "$pid"; then kill -KILL "$pid" 2>/dev/null; out stopped "$pid" killed; else out stopped "$pid"; fi
rm -f "$run/$name.ready"
`);

/** Args: <root>. Installed versions, verified runtimes, and every profile's daemons. */
export const LIST_SCRIPT = script(String.raw`
for dir in "$root"/versions/*/; do
  [ -f "$dir.install-complete" ] && out installed "$(basename "$dir")"
done
for dir in "$root"/runtimes/*/; do
  [ -f "$dir.verified" ] && out runtime "$(basename "$dir")"
done
for pidfile in "$root"/run/*/moshi-v*.pid; do
  [ -f "$pidfile" ] || continue
  pid=$(pid_of "$pidfile")
  if daemon_alive "$pidfile"; then state=alive; else state=dead; fi
  out daemon "$(basename "$(dirname "$pidfile")")" "$(basename "$pidfile" .pid)" "$pid" "$state"
done
`);

/**
 * Args: <root> <token> <version to keep>... Removes version directories that are not kept and
 * whose daemon no longer runs in any profile (an endpoint name ends with -<version>), then
 * runtimes no remaining version uses. Run under the install lock.
 */
export const PRUNE_SCRIPT = script(String.raw`
token=$2
shift 2
in_use() { # <installId>: a live or unverified daemon in any profile
  for file in "$root"/run/*/moshi-v*-"$1".*; do
    case $file in *.pid|*.ready|*.token|*.sock) ;; *) continue ;; esac
    [ -e "$file" ] || continue
    base=$(printf '%s' "$file" | sed 's/\.[^.]*$//')
    [ "$(version_of "$(basename "$base")")" = "$1" ] || continue
    endpoint_state "$base" "$1"
    [ "$d_state" = dead ] || return 0
  done
  return 1
}
for dir in "$root"/versions/*/; do
  [ -d "$dir" ] || continue
  version=$(basename "$dir")
  keep=no
  for wanted in "$@"; do [ "$wanted" = "$version" ] && keep=yes; done
  [ "$keep" = yes ] && continue
  if in_use "$version"; then out kept "$version" running; continue; fi
  mv "$dir" "$root/staging/$token.prune" && rm -rf "$root/staging/$token.prune" && out removed version "$version"
done
for dir in "$root"/runtimes/*/; do
  [ -d "$dir" ] || continue
  runtime=$(basename "$dir")
  used=no
  for marker in "$root"/versions/*/.runtime-node; do
    [ -f "$marker" ] && [ "$(cat "$marker")" = "$runtime" ] && used=yes
  done
  [ "$used" = yes ] && continue
  mv "$dir" "$root/staging/$token.prune" && rm -rf "$root/staging/$token.prune" && out removed runtime "$runtime"
done
out done
`);

/**
 * Args: <root> <profile>. Census of live and unknown endpoints. Each record carries the
 * process evidence, the installed bridge reference, app version and ready JSON when present.
 */
export const ENDPOINTS_SCRIPT = script(String.raw`
profile=$2
case $profile in */*|.*|"") fail bad-profile "bad profile" ;; esac
run="$root/run/$profile"
out root "$root"
names=$(for file in "$run"/moshi-v*; do
  [ -e "$file" ] || continue
  case $file in (*.pid|*.ready|*.token|*.sock) basename "$file" | sed 's/\.[^.]*$//' ;; esac
done | sort -u)
for name in $names; do
  version=$(version_of "$name")
  dir="$root/versions/$version"
  d_engine=$(cat "$dir/.engine" 2>/dev/null)
  case $d_engine in
    node|rust) ;;
    *) case $version in rust-*) d_engine=rust ;; *) d_engine=node ;; esac ;;
  esac
  endpoint_state "$run/$name" "$version"
  [ "$d_state" != dead ] || continue
  bridge=-
  if [ "$d_state" = live ]; then
    if [ "$d_engine" = rust ]; then
      [ -x "$dir/moshi-daemon" ] && bridge=moshi-daemon
    else
      runtime=$(cat "$dir/.runtime-node" 2>/dev/null)
      case $runtime in */*|.*|"") ;; *) [ -x "$root/runtimes/$runtime/bin/node" ] && bridge=$runtime ;; esac
    fi
  fi
  ready=$(grep -m 1 '^MOSHI_DAEMON_READY ' "$run/$name.ready" 2>/dev/null | sed 's/^MOSHI_DAEMON_READY //')
  app_version=$(cat "$dir/.app-version" 2>/dev/null)
  case $app_version in ""|*[!0-9A-Za-z.+_-]*) app_version=- ;; esac
  [ -n "$d_pid" ] || d_pid=-
  [ -n "$d_nonce" ] || d_nonce=-
  out endpoint "$name" "$d_engine" "$d_state" "$d_pid" "$d_nonce" "$bridge" "$app_version" "$ready"
done
out done
`);

/**
 * Args: <root> <profile> <endpoint name>. The token of that daemon (it changes with every
 * start), only while the daemon runs; read here so it never passes through a file on the Mac
 * that another client could have left.
 */
export const TOKEN_SCRIPT = script(String.raw`
profile=$2; name=$3
case $profile in */*|.*|"") fail bad-profile "bad profile" ;; esac
case $name in moshi-v*) ;; *) fail bad-profile "bad endpoint name" ;; esac
case $name in */*) fail bad-profile "bad endpoint name" ;; esac
run="$root/run/$profile"
daemon_alive "$run/$name.pid" || fail not-running "daemon $name is not running"
if [ -n "$4" ] && { [ "$d_pid" != "$4" ] || [ "$d_nonce" != "$5" ]; }; then
  fail not-running "daemon $name has been replaced"
fi
token=$(cat "$run/$name.token" 2>/dev/null) || fail not-running "daemon $name has no token"
out token "$token"
`);

/**
 * Args: <root> <profile> <keep log days>. What dead daemons of the profile left in its runtime
 * directory (the remote counterpart of daemon-leftovers.ts): socket, pid file, ready file and
 * token of a daemon proven not running; its log once older than <days>; launch files older than
 * a day. A daemon still starting (token or socket but no pid file yet, younger than a minute) is
 * left alone. History is never touched: the next daemon restores from it.
 */
export const CLEANUP_SCRIPT = script(String.raw`
profile=$2; keep_days=$3
case $profile in */*|.*|"") fail bad-profile "bad profile" ;; esac
run="$root/run/$profile"
[ -d "$run" ] || { out done; exit 0; }
names=$(for f in "$run"/moshi-v*; do
  base=$(basename "$f")
  case $base in (*.sock|*.pid|*.token|*.ready|*.log) printf '%s\n' "$base" | sed 's/\.[a-z]*$//' ;; esac
done | sort -u)
for name in $names; do
  if [ -f "$run/$name.pid" ] || [ -f "$run/$name.ready" ]; then
    endpoint_state "$run/$name" "$(version_of "$name")"
    [ "$d_state" = dead ] || continue
  elif [ -n "$(find "$run" -maxdepth 1 \( -name "$name.token" -o -name "$name.sock" \) -mmin -1 2>/dev/null)" ]; then
    continue
  fi
  for suffix in sock pid ready token; do
    if [ -e "$run/$name.$suffix" ] && rm -f "$run/$name.$suffix"; then out removed "$name.$suffix"; fi
  done
  if [ -n "$(find "$run" -maxdepth 1 -name "$name.log" -mtime "+$keep_days" 2>/dev/null)" ]; then
    rm -f "$run/$name.log" && out removed "$name.log"
  fi
done
find "$run" -maxdepth 1 -name '.launch-*.out' -mtime +0 -exec rm -f {} + 2>/dev/null

proxy_owner_dead() {
  proxy_pid=$1; proxy_nonce=$2
  if [ -d /proc/1 ]; then
    if [ ! -d "/proc/$proxy_pid" ]; then ! pid_alive "$proxy_pid"; return; fi
    if [ "$(sed 's/^.*) //' "/proc/$proxy_pid/stat" 2>/dev/null | cut -d' ' -f1)" = Z ]; then return 0; fi
    # A readable, different launch nonce proves PID reuse. Unreadable evidence stays unknown.
    actual_nonce=$(tr '\000' '\n' < "/proc/$proxy_pid/cmdline" 2>/dev/null | awk 'next_arg {print; exit} $0 == "--launch-nonce" {next_arg=1}')
  else
    if ! pid_alive "$proxy_pid" && ! ps -p "$proxy_pid" -o pid= >/dev/null 2>&1; then return 0; fi
    actual_nonce=$(ps -ww -o args= -p "$proxy_pid" 2>/dev/null | sed -n 's/.* --launch-nonce \([A-Za-z0-9._-]*\) .*/\1/p')
  fi
  [ -n "$actual_nonce" ] && [ "$actual_nonce" != "$proxy_nonce" ]
}

proxy_socket_dead() {
  socket=$1; descriptor_id=$2
  case $socket in *\\*) return 1 ;; esac
  socket_dir=$(dirname "$socket"); socket_name=$(basename "$socket")
  expected="mcp-proxy-$descriptor_id.sock"
  # Rust builds may place their proxy in mcp-proxies/ and use the ID as the socket name.
  short_base=$run
  if [ "$3" = rust ]; then short_base="$run/mcp-proxies"; fi
  case $socket_name in
    "$expected") ;;
    "$descriptor_id.sock") [ "$3" = rust ] || return 1 ;;
    s-*.sock)
      name_hash=$(printf '%s' "$expected" | sha256_of | cut -c1-16)
      if [ "$socket_name" != "s-$name_hash.sock" ]; then
        [ "$3" = rust ] || return 1
        name_hash=$(printf '%s' "$descriptor_id.sock" | sha256_of | cut -c1-16)
        [ "$socket_name" = "s-$name_hash.sock" ] || return 1
      fi ;;
    *) return 1 ;;
  esac
  if [ "$socket_dir" != "$run" ] && [ "$socket_dir" != "$short_base" ]; then
    run_hash=$(printf '%s' "$run" | sha256_of | cut -c1-12)
    short_hash=$(printf '%s' "$short_base" | sha256_of | cut -c1-12)
    [ "$(printf '%s' "$run_hash" | wc -c)" -eq 12 ] && [ "$(printf '%s' "$short_hash" | wc -c)" -eq 12 ] || return 1
    uid=$(id -u)
    tmp=$TMPDIR
    [ -n "$tmp" ] || tmp=$TMP
    [ -n "$tmp" ] || tmp=$TEMP
    [ -n "$tmp" ] || tmp=/tmp
    tmp=$(printf '%s' "$tmp" | sed 's:/*$::')
    case $socket_dir in
      "$tmp/moshi-d-$uid/$run_hash"|"/tmp/moshi-d-$uid/$run_hash"|"$tmp/moshi-d-$uid/$short_hash"|"/tmp/moshi-d-$uid/$short_hash") ;;
      *) return 1 ;;
    esac
    [ ! -L "$(dirname "$socket_dir")" ] || return 1
  fi
  [ ! -L "$socket_dir" ] && [ ! -L "$socket" ] && [ -S "$socket" ] || return 1
  physical=$(cd "$socket_dir" && pwd -P) || return 1
  if [ -r /proc/net/unix ]; then
    # A dead descriptor can name a path now held by a live listener. Keep any such socket.
    awk -v path="$socket" -v physical="$physical/$socket_name" -v name="$socket_name" '
      NR > 1 {
        for (i = 0; i < 7; i++) sub(/^[^[:space:]]+[[:space:]]*/, "")
        if ($0 == path || $0 == physical || $0 == name || $0 == "./" name) found=1
      }
      END { exit (NR == 0 || found) }
    ' /proc/net/unix
  elif command -v lsof >/dev/null 2>&1; then
    sockets=$(lsof -nP -a -u "$(id -un)" -U -Fn 2>/dev/null) || return 1
    ! printf '%s\n' "$sockets" | grep -Fx -e "n$socket" -e "n$physical/$socket_name" -e "n$socket_name"
  else
    return 1
  fi
}

if [ ! -L "$root/run" ] && [ ! -L "$run" ] && [ ! -L "$run/mcp-proxies" ]; then
  for desc in "$run"/mcp-proxies/*.json; do
    [ -f "$desc" ] && [ ! -L "$desc" ] || continue
    descriptor_id=$(basename "$desc" .json)
    case $descriptor_id in ""|*[!A-Za-z0-9_-]*) continue ;; esac
    meta=$(cat "$desc" 2>/dev/null) || continue
    proxy_pid=$(printf '%s\n' "$meta" | sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([1-9][0-9]*\)[[:space:]]*[,}].*/\1/p')
    proxy_nonce=$(printf '%s\n' "$meta" | sed -n 's/.*"launchNonce"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9._-]*\)".*/\1/p')
    case $proxy_pid in ""|*[!0-9]*) continue ;; esac
    [ -n "$proxy_nonce" ] && proxy_owner_dead "$proxy_pid" "$proxy_nonce" || continue
    socket=$(printf '%s\n' "$meta" | sed -n 's/.*"socketPath"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    engine=$(printf '%s\n' "$meta" | sed -n 's/.*"engine"[[:space:]]*:[[:space:]]*"\([a-z]*\)".*/\1/p')
    [ "$meta" = "$(cat "$desc" 2>/dev/null)" ] || continue
    if proxy_socket_dead "$socket" "$descriptor_id" "$engine" && [ "$meta" = "$(cat "$desc" 2>/dev/null)" ]; then
      rm -f "$socket" && out removed "$(basename "$socket")"
    fi
    if [ "$meta" = "$(cat "$desc" 2>/dev/null)" ]; then
      rm -f "$desc" && out removed "mcp-proxies/$(basename "$desc")"
    fi
  done
fi
out done
`);

export type ScriptLine = { key: string; values: string[]; rest: string };

/** The `MOSHI_RD` lines of a script's stdout, in order. */
export function parseScriptOutput(stdout: string): ScriptLine[] {
  const lines: ScriptLine[] = [];
  for (const raw of stdout.split("\n")) {
    if (!raw.startsWith("MOSHI_RD ")) continue;
    const body = raw.slice("MOSHI_RD ".length).replace(/\r$/u, "");
    const space = body.indexOf(" ");
    const key = space === -1 ? body : body.slice(0, space);
    const rest = space === -1 ? "" : body.slice(space + 1);
    lines.push({ key, values: rest ? rest.split(" ") : [], rest });
  }
  return lines;
}
