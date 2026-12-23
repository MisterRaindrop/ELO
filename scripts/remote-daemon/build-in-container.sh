#!/bin/sh
# Runs inside the toolchain container (Dockerfile here) for one architecture; started by
# build-remote-daemon.mjs, which verified every input's hash first.
#
# In  /in:  node.tar.gz (the pinned official Node), headers.tar.gz, node-pty.tgz,
#           node-addon-api.tgz, daemon/ (the bundle from vite.daemon.config.ts)
# Env:      ARCH (x64|arm64), NODE_VERSION, NAPI_VERSION, GLIBC_FLOOR, GLIBCXX_FLOOR, DAEMON_FILE,
#           NODE_FILE, SOURCE_DATE_EPOCH
# Out /out: $DAEMON_FILE, $NODE_FILE, build-report.json
#
# Builds node-pty against the pinned Node's headers at N-API $NAPI_VERSION, refuses a pty.node that
# needs a newer glibc (or libstdc++) than the floor, proves it under the pinned Node (a PTY echoes, and the
# daemon bundle starts and reports ready), then packs both tarballs reproducibly: sorted names,
# owner 0, mtimes at SOURCE_DATE_EPOCH, gzip without a timestamp.
set -eu

# The host resolves the Node inputs' Git time. Standalone invocations use the
# same fixed fallback as a source tree without Git history.
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-0}"
case "$SOURCE_DATE_EPOCH" in *[!0-9]*) echo "invalid SOURCE_DATE_EPOCH" >&2; exit 1 ;; esac

work=/work
rm -rf "$work"
mkdir -p "$work"
node_dir_name="node-v${NODE_VERSION}-linux-${ARCH}"

echo "== Node ${NODE_VERSION} (${ARCH})"
tar -xzf /in/node.tar.gz -C "$work"
node_home="$work/$node_dir_name"
export PATH="$node_home/bin:$PATH"
[ "$(node --version)" = "v${NODE_VERSION}" ] || { echo "unexpected node version $(node --version)" >&2; exit 1; }

tar -xzf /in/headers.tar.gz -C "$work"
headers="$work/node-v${NODE_VERSION}"

echo "== node-pty"
mkdir -p "$work/src"
tar -xzf /in/node-pty.tgz -C "$work/src"
pty_src="$work/src/package"
mkdir -p "$pty_src/node_modules"
tar -xzf /in/node-addon-api.tgz -C "$pty_src/node_modules"
mv "$pty_src/node_modules/package" "$pty_src/node_modules/node-addon-api"
cat > "$work/napi.gypi" <<EOF
{ "target_defaults": { "defines": [ "NAPI_VERSION=${NAPI_VERSION}" ] } }
EOF
node_gyp="$node_home/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js"
(cd "$pty_src" && PYTHON=python3.11 node "$node_gyp" rebuild --jobs=2 --nodedir="$headers" -- -I "$work/napi.gypi")
pty_node="$pty_src/build/Release/pty.node"
strip --strip-unneeded "$pty_node"

echo "== glibc needs"
glibc_max=$(objdump -T "$pty_node" | grep -o 'GLIBC_[0-9.]*' | sed 's/GLIBC_//' | sort -t. -k1,1n -k2,2n -k3,3n | uniq | tail -1)
glibcxx_max=$(objdump -T "$pty_node" | grep -o 'GLIBCXX_[0-9.]*' | sed 's/GLIBCXX_//' | sort -t. -k1,1n -k2,2n -k3,3n | uniq | tail -1)
echo "pty.node needs GLIBC ${glibc_max:-none}, GLIBCXX ${glibcxx_max:-none}"
above_floor() { # <need> <floor>: true when need > floor
  [ -n "$1" ] && [ "$1" != "$2" ] &&
    [ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)" = "$1" ]
}
if above_floor "$glibc_max" "$GLIBC_FLOOR"; then
  echo "pty.node needs glibc $glibc_max, above the floor $GLIBC_FLOOR" >&2
  exit 1
fi
if above_floor "$glibcxx_max" "$GLIBCXX_FLOOR"; then
  echo "pty.node needs GLIBCXX $glibcxx_max, above the floor $GLIBCXX_FLOOR" >&2
  exit 1
fi

echo "== stage"
stage="$work/stage"
mkdir -p "$stage/node_modules/node-pty/build/Release"
cp /in/daemon/daemon-entry.js /in/daemon/moshi-pane.js /in/daemon/package.json "$stage/"
cp "$pty_src/package.json" "$pty_src/LICENSE" "$stage/node_modules/node-pty/"
(cd "$pty_src" && find lib -name '*.js' ! -name '*.test.js' | while read -r file; do
  mkdir -p "$stage/node_modules/node-pty/$(dirname "$file")"
  cp "$file" "$stage/node_modules/node-pty/$file"
done)
cp "$pty_node" "$stage/node_modules/node-pty/build/Release/pty.node"

echo "== smoke: PTY under the pinned Node"
cat > "$work/pty-smoke.cjs" <<'EOF'
const pty = require(process.argv[2])
const token = 'moshi-remote-pty-ok'
let output = ''
const child = pty.spawn('/bin/sh', ['-c', `printf '%s' ${token}`], { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/', env: process.env })
const timer = setTimeout(() => { console.error('pty smoke timed out:', JSON.stringify(output)); process.exit(1) }, 20000)
child.onData((data) => { output += data })
child.onExit(({ exitCode }) => {
  clearTimeout(timer)
  if (exitCode !== 0 || !output.includes(token)) { console.error('pty smoke failed:', exitCode, JSON.stringify(output)); process.exit(1) }
  console.log(`${token} node=${process.version} napi=${process.versions.napi}`)
})
EOF
node "$work/pty-smoke.cjs" "$stage/node_modules/node-pty"

echo "== smoke: daemon bundle starts and reports ready"
mkdir -p "$work/home" "$work/run"
HOME="$work/home" node "$stage/daemon-entry.js" --runtime-dir "$work/run" --daemon-version smoke \
  --ready stdout > "$work/daemon.out" 2> "$work/daemon.err" &
daemon_pid=$!
ready=no
i=0
while [ $i -lt 100 ]; do
  if grep -q '^MOSHI_DAEMON_READY ' "$work/daemon.out" 2>/dev/null; then ready=yes; break; fi
  if ! kill -0 "$daemon_pid" 2>/dev/null; then break; fi
  sleep 0.2
  i=$((i + 1))
done
kill -TERM "$daemon_pid" 2>/dev/null || true
wait "$daemon_pid" 2>/dev/null || true
if [ "$ready" != yes ]; then
  echo "daemon did not report ready" >&2
  cat "$work/daemon.out" "$work/daemon.err" >&2
  exit 1
fi
echo "daemon ready: $(head -c 200 "$work/daemon.out")"

echo "== pack"
pack() { # <source dir> <output file>
  (cd "$1" && tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@${SOURCE_DATE_EPOCH}" \
    --format=gnu -cf - .) | gzip -n -9 > "$2"
}
chmod -R u=rwX,go=rX "$stage"
pack "$stage" "/out/$DAEMON_FILE"

runtime="$work/runtime/$node_dir_name"
mkdir -p "$runtime/bin"
cp "$node_home/bin/node" "$runtime/bin/node"
cp "$node_home/LICENSE" "$runtime/LICENSE"
chmod -R u=rwX,go=rX "$runtime"
pack "$work/runtime" "/out/$NODE_FILE"

node_sha=$(sha256sum "$node_home/bin/node" | cut -d' ' -f1)
cat > /out/build-report.json <<EOF
{ "arch": "${ARCH}", "nodeExecutableSha256": "${node_sha}", "nodeDirName": "${node_dir_name}", "ptyGlibcMax": "${glibc_max}", "ptyGlibcxxMax": "${glibcxx_max}", "buildGlibc": "$(ldd --version | head -1 | awk '{print $NF}')" }
EOF
echo "== done"
