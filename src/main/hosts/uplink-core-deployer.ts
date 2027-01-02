import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { AppSnapshot, HostRecord, SidebarProjectsState } from "../../shared/contracts";
import type { HostBinding, UplinkDeployCoreOptions, UplinkDeployCoreResult } from "../../shared/uplink/contracts";
import { normalizeReleaseVersion } from "../agent-cli-update/agent-cli-update-registry";
import { targetSignature } from "./host-binding";
import { currentWorktree } from "./host-task-projection";
import { wireId } from "./host-uplink-store";
import { remoteNodePath } from "./remote-chat-transport";

interface CoreRemote {
  host: HostRecord;
  binding: HostBinding;
  os: string;
  machine: string;
  run(argv: string[], stdin?: string | Buffer, timeoutMs?: number): Promise<string>;
}

interface CoreDeployerOptions {
  connect(hostId: string): Promise<CoreRemote>;
  artifactDirs: string[];
  getSnapshot?(): AppSnapshot | undefined;
  getProjects?(): Promise<SidebarProjectsState>;
}

export function validCoreRoot(path: string): boolean {
  return path.length <= 4096 && !/[\p{Cc}\u2028\u2029]/u.test(path) && !path.split("/").includes("..") &&
    (path === "~" || path.startsWith("~/") || (posix.isAbsolute(path) && posix.normalize(path) !== "/"));
}

export function coreRootCandidates(host: HostRecord, snapshot?: AppSnapshot, projects?: SidebarProjectsState) {
  const paths = new Set<string>();
  const add = (path?: string) => { if (path && validCoreRoot(path)) paths.add(path); };
  if (projects) {
    for (const group of [projects.directories, projects.pinnedWorktrees, projects.shownWorktrees]) {
      for (const dir of group ?? []) if (dir.hostId === host.id) add(dir.path);
    }
    for (const path of projects.directoryOrders?.[host.id] ?? []) add(path);
  }
  const entry = snapshot?.hosts.find((h) => h.host.id === host.id && targetSignature(h.host) === targetSignature(host));
  for (const session of entry?.sessions ?? []) {
    if (session.hostId !== host.id || session.cloud) continue;
    const origin = currentWorktree(host, session);
    add(origin?.repo);
    add(origin?.path);
    add(session.cwd);
  }
  return [...new Set([...Array.from(paths).slice(0, 61), "/workspace", "/data", "~"])];
}

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const manifest = z.object({
  protocolVersion: z.literal(1), version: z.string(),
  artifacts: z.array(z.object({
    platform: z.enum(["linux", "darwin"]), arch: z.enum(["x64", "arm64"]), file: z.string(),
    binarySha256: sha, archiveSha256: sha,
  })),
});

async function coreArchive(dirs: string[], platform: string, arch: string) {
  for (const dir of dirs) {
    const json = await readFile(join(dir, "core-manifest.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!json) continue;
    const data = manifest.parse(JSON.parse(json));
    const record = data.artifacts.find((a) => a.arch === arch && a.platform === platform);
    if (!record) continue;
    const version = normalizeReleaseVersion(data.version);
    if (!version || record.file !== `elo-core-${platform}-${arch}.tar.gz`) throw new Error("Invalid Core manifest");
    const bytes = await readFile(join(dir, record.file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!bytes) continue;
    if (!bytes.length || bytes.length > 128 * 1024 * 1024 ||
        createHash("sha256").update(bytes).digest("hex") !== record.archiveSha256) throw new Error("Invalid Core archive");
    return { ...record, bytes, version };
  }
}

async function chatHostBundle(dirs: string[]) {
  // The bootstrap supplies both Resources and Resources/core, or out/core in development.
  const candidates = new Set(dirs.flatMap((dir) => [
    join(dir, "chat-host", "elo-chat-host.mjs"),
    ...(basename(dir) === "core" ? [join(dir, "..", "chat-host", "elo-chat-host.mjs")] : []),
  ]));
  for (const path of candidates) {
    const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!bytes) continue;
    if (!bytes.length || bytes.length > 128 * 1024 * 1024) throw new Error("Invalid chat host bundle");
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
}

// Only literal positional arguments cross the shell boundary. Canonicalize on the
// remote filesystem, where $HOME, symlinks and directory existence are authoritative.
const discoverRoots = String.raw`set -eu
printf '%s\0' "$HOME"
for dir do
  case "$dir" in
    '~') dir="$HOME" ;;
    '~/'*) dir="$HOME/$(printf '%s' "$dir" | cut -c 3-)" ;;
  esac
  [ -d "$dir" ] || continue
  resolved=$(CDPATH= cd -P "$dir" && pwd -P) || continue
  [ "$resolved" = / ] || printf '%s\0' "$resolved"
done`;

const verifySha256 = String.raw`check() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$1" "$2" | sha256sum -c - >/dev/null
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >/dev/null
  else
    [ "$(openssl dgst -sha256 -r "$2" | awk '{print $1}')" = "$1" ]
  fi
}`;

const installChatHost = String.raw`set -eu
umask 077
bin="$HOME/.moshi/bin"
file="$bin/elo-chat-host.mjs"
[ ! -L "$HOME/.moshi" ] && [ ! -L "$bin" ] && [ ! -L "$file" ] && [ ! -d "$file" ] || exit 1
mkdir -p "$bin"
cd "$bin"
tmp=$(mktemp .chat-host.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
${verifySha256}
check "$1" "$tmp"
chmod 0755 "$tmp"
mv -f "$tmp" "$file"`;

const installBinary = String.raw`set -eu
umask 077
bin="$HOME/.local/bin"
mkdir -p "$bin"
[ ! -d "$bin/elo-core" ]
tmp=$(mktemp -d "$bin/.core.XXXXXXXX")
trap 'rm -f "$tmp/archive" "$tmp/elo-core"; rmdir "$tmp"' EXIT
cd "$tmp"
cat > archive
${verifySha256}
check "$1" archive
tar -xOzf archive elo-core > elo-core
check "$2" elo-core
chmod 0755 elo-core
[ "$(./elo-core --version)" = "elo-core $3" ]
./elo-core serve --help | grep -q -- '--display-name'
mv -f elo-core "$bin/elo-core"
printf '%s\n' "$3"`;

const label = "com.misterraindrop.elo.serve";
function serviceDefinition(platform: string, args: string[]) {
  if (platform === "linux") {
    // ExecStart has its own quoting, specifiers and variable expansion. No shell.
    const quote = (s: string) => '"' + s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
      .replaceAll("%", "%%").replaceAll("$", () => "$$") + '"';
    return `[Unit]
Description=ELO mobile Core

[Service]
ExecStart=${args.map(quote).join(" ")}
Restart=on-failure
RestartSec=2
UMask=0077

[Install]
WantedBy=default.target
`;
  }
  const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>
${args.map((arg) => "<string>" + xml(arg) + "</string>").join("\n")}
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
</dict></plist>
`;
}

const installService = String.raw`set -eu
umask 077
[ "$HOME" = "$3" ]
[ ! -L "$HOME/.moshi" ] && [ ! -L "$HOME/.moshi/run" ] || exit 1
mkdir -p "$HOME/.moshi/run"
chmod 0700 "$HOME/.moshi/run"
if [ "$1" = linux ]; then
  dir="$HOME/.config/systemd/user"
  file=elo-serve.service
  command -v systemctl >/dev/null
  loginctl --no-ask-password enable-linger "$(id -un)" </dev/null >/dev/null 2>&1 || true
  systemctl --user show --property=Version >/dev/null
else
  dir="$HOME/Library/LaunchAgents"
  file=${label}.plist
  domain="gui/$(id -u)"
  launchctl print "$domain" >/dev/null
fi
mkdir -p "$dir"
[ ! -d "$dir/$file" ]
tmp=$(mktemp "$dir/.elo-serve.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
[ "$(wc -c < "$tmp")" -eq "$2" ]
chmod 0600 "$tmp"
mv -f "$tmp" "$dir/$file"
if [ "$1" = linux ]; then
  systemctl --user daemon-reload
  systemctl --user enable "$file"
  systemctl --user restart "$file"
else
  launchctl bootout "$domain/${label}" >/dev/null 2>&1 || true
  launchctl bootstrap "$domain" "$dir/$file"
fi`;

// Restarting Uplink may close the very SSH stream carrying this request.
// Let the command finish independently, and acknowledge its exit on a fresh connection.
const enableCore = String.raw`set -eu
umask 077
bin="$HOME/.moshi/uplink/current/elo-uplink"
if [ ! -x "$bin" ]; then bin="$HOME/.local/bin/elo-uplink"; fi
if [ ! -x "$bin" ]; then bin=$(command -v elo-uplink); fi
dir="$HOME/.moshi/run/$1"
mkdir "$dir"
nohup sh -c '
  if "$1" up --with-core --core-uds "$HOME/.moshi/run/mobile.sock"; then
    touch "$2/ok"
  else
    touch "$2/failed"
  fi
' elo-up "$bin" "$dir" </dev/null >/dev/null 2>&1 &`;

const verifyCore = String.raw`set -eu
dir="$HOME/.moshi/run/$1"
[ -d "$dir" ] || { echo uplink; exit 0; }
socket="$HOME/.moshi/run/mobile.sock"
listening() {
  test ! -L "$socket" || return 1
  test -S "$socket" || return 1
  if command -v python3 >/dev/null 2>&1; then
    python3 -I -c 'import socket,sys;s=socket.socket(socket.AF_UNIX);s.settimeout(1);s.connect(sys.argv[1]);s.close()' "$socket"
  elif command -v perl >/dev/null 2>&1; then
    perl -MIO::Socket::UNIX -e 'alarm 1; IO::Socket::UNIX->new(Peer => $ARGV[0]) or exit 1' "$socket"
  else
    nc -z -w 1 -U "$socket"
  fi
}
result=""
i=0
while [ "$i" -lt 20 ]; do
  if [ -f "$dir/failed" ]; then result=uplink; break; fi
  if [ -f "$dir/ok" ] && listening 2>/dev/null; then result=ready; break; fi
  sleep 1
  i=$((i + 1))
done
if [ -z "$result" ]; then
  if [ -f "$dir/ok" ]; then result=socket; else result=uplink; fi
fi
rm -f "$dir/ok" "$dir/failed"
rmdir "$dir" 2>/dev/null || true
printf '%s\n' "$result"`;

// Only a fixed wake category may leave the hook. Discard the agent's JSON stdin
// and detach all descriptors, including when the remote Mac has no GNU timeout.
const notifyHook = String.raw`#!/bin/sh
case "$1" in approval_needed|agent_completed) ;; *) exit 0 ;; esac
(
  core="$HOME/.local/bin/elo-core"
  if command -v timeout >/dev/null 2>&1; then
    timeout -k 1 7 "$core" notify-hook --event "$1" || true
  else
    "$core" notify-hook --event "$1" &
    child=$!
    (sleep 7; kill -KILL "$child" 2>/dev/null || true) &
    timer=$!
    wait "$child" || true
    kill "$timer" 2>/dev/null || true
  fi
) </dev/null >/dev/null 2>&1 &
exit 0
`;

// Merge on the host. Settings (including any env/credentials) never enter SSH
// stdout. Append groups so all existing Codex handler/trust indices stay put.
const mergeHooks = String.raw`import json, os, sys, tempfile
from pathlib import Path
os.umask(0o077)
home = Path(os.environ["HOME"])
opt_in = sys.argv[1] == "yes"
helper = home / ".local/bin/elo-hook-notify"
updates = []
def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs): raise ValueError()
    return obj
def write(path, data, mode, previous):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            os.fchmod(f.fileno(), mode)
        if path.is_symlink() or (path.read_bytes() if path.exists() else None) != previous:
            raise ValueError()
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
for agent, filename, approval in [("claude", "settings.json", "Notification"), ("codex", "hooks.json", "PermissionRequest")]:
    path = home / ("." + agent) / filename
    if not opt_in and not path.exists(): continue
    if path.is_symlink() or path.parent.is_symlink(): raise ValueError()
    before = path.read_bytes() if path.exists() else None
    data = json.loads(before, object_pairs_hook=unique) if before is not None else {}
    hooks = data.setdefault("hooks", {})
    changed = False
    for event, wake in [(approval, "approval_needed"), ("Stop", "agent_completed")]:
        groups = hooks.setdefault(event, [])
        if not isinstance(groups, list): raise ValueError()
        command = '"$HOME/.local/bin/elo-hook-notify" ' + wake
        if any(isinstance(group, dict) and isinstance(group.get("hooks"), list) and
               any(isinstance(h, dict) and h.get("type") == "command" and h.get("command") == command
                   for h in group["hooks"]) for group in groups): continue
        timeout = "timeout" if agent == "claude" else "timeoutSec"
        groups.append({"hooks": [{"type": "command", "command": command, timeout: 2}]})
        changed = True
    after = (json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode() if changed else None
    updates.append((path, before, after))
if helper.is_symlink(): raise ValueError()
body = sys.stdin.buffer.read()
if len(body) != int(sys.argv[2]): raise ValueError()
write(helper, body, 0o700, helper.read_bytes() if helper.exists() else None)
for path, before, after in updates:
    if after is not None: write(path, after, 0o600, before)
print("installed" if updates else "absent")`;

async function verifyRestart(remote: CoreRemote, marker: string) {
  // Uplink-only connections are lost during a successful restart. Don't repeat
  // the mutation, only retry the readiness check.
  for (let attempt = 0; ; attempt++) {
    try {
      return await remote.run(["sh", "-c", verifyCore, "verify-core", marker], "", 26_000);
    } catch (error) {
      if (attempt === 2) throw error;
      await delay(1000 * (attempt + 1));
    }
  }
}

export class UplinkCoreDeployer {
  constructor(private readonly options: CoreDeployerOptions) {}

  async deployRemoteCore(hostId: string, options: UplinkDeployCoreOptions = {}): Promise<UplinkDeployCoreResult> {
    const status: UplinkDeployCoreResult = { ok: false, coreVersion: "", socketReady: false, roots: [], hooksInstalled: false };
    let error = "Cannot verify the remote Uplink identity";
    try {
      const remote = await this.options.connect(hostId);
      const { host, binding, os, machine } = remote;
      if (host.id !== hostId || binding.localHostId !== hostId ||
          targetSignature(binding.boundTarget) !== targetSignature(host)) throw new Error();
      const platform = os === "Linux" ? "linux" : os === "Darwin" ? "darwin" : undefined;
      const arch = machine === "x86_64" ? "x64" : machine === "aarch64" || machine === "arm64" ? "arm64" : undefined;
      if (!platform || !arch) return { ...status, error: "Unsupported remote Core platform or architecture" };
      error = "Invalid Core manifest or archive checksum";
      const artifact = await coreArchive(this.options.artifactDirs, platform, arch);
      if (!artifact) return { ...status, error: `Missing elo-core-${platform}-${arch}.tar.gz or core-manifest.json` };
      error = "Missing or invalid chat-host/elo-chat-host.mjs";
      const chatHost = await chatHostBundle(this.options.artifactDirs);
      if (!chatHost) throw new Error();

      error = "No valid remote workspace roots";
      const candidates = options.roots ?? coreRootCandidates(host, this.options.getSnapshot?.(), await this.options.getProjects?.());
      if (candidates.length > 64 || !candidates.length || !candidates.every(validCoreRoot)) throw new Error();
      const paths = await remote.run(["sh", "-c", discoverRoots, "core-roots", ...candidates]);
      const [home, ...found] = paths.split("\0");
      const roots = [...new Set(found.filter(Boolean))];
      if (!home || ![home, ...roots].every((path) => posix.isAbsolute(path) && validCoreRoot(path)) ||
          !roots.length || roots.length > candidates.length) throw new Error();
      status.roots = roots;
      const name = (host.displayName.trim() || host.address).replace(/\p{Cc}/gu, " ").slice(0, 128).replace(/[\ud800-\udbff]$/u, "");
      const service = serviceDefinition(platform, [
        home + "/.local/bin/elo-core", "serve", "--uplink-uds", home + "/.moshi/run/mobile.sock",
        "--host-id", wireId(binding.uplinkHostId),
        ...(name.startsWith("-") ? ["--display-name=" + name] : ["--display-name", name]), "--always-on", "true",
        ...roots.flatMap((dir) => ["--root", dir]),
      ]);
      error = "Remote elo-chat-host requires Node.js >= 22.5";
      const node = await remote.run(["sh", "-c", remoteNodePath + "\nnode -v", "chat-host-node"]);
      const match = /^v(\d+)\.(\d+)\.\d+$/u.exec(node.trim());
      if (!match || Number(match[1]) < 22 || (Number(match[1]) === 22 && Number(match[2]) < 5)) throw new Error();
      error = "Chat host upload or SHA-256 verification failed";
      await remote.run(["sh", "-c", installChatHost, "install-chat-host", chatHost.sha256], chatHost.bytes, 120_000);
      error = "Core upload or verification failed. Check that the archive supports --display-name";
      const version = await remote.run(["sh", "-c", installBinary, "install-core", artifact.archiveSha256,
        artifact.binarySha256, artifact.version], artifact.bytes, 120_000);
      if (version !== artifact.version) throw new Error();
      status.coreVersion = version;

      error = platform === "linux" ? "Cannot start elo-serve.service with user systemd" : "Cannot start the Core LaunchAgent in the GUI session";
      await remote.run(["sh", "-c", installService, "core-service", platform, String(Buffer.byteLength(service)), home], service);
      error = "Uplink restart with Core failed or timed out";
      const marker = ".core-" + randomUUID();
      // Even a lost launch reply can have started the restart. Only the private
      // per-attempt acknowledgement plus a successful connect constitutes success.
      await remote.run(["sh", "-c", enableCore, "enable-core", marker], "", 10_000).catch(() => {});
      const result = await verifyRestart(remote, marker);
      if (result === "socket") error = "Core mobile socket is not listening";
      if (result !== "ready") throw new Error();
      status.socketReady = true;

      if (options.enableHooks !== false) {
        error = "Core is ready but hook installation failed. Check notify-hook support, Python 3 and agent settings";
        const installed = await remote.run(["sh", "-c", `set -eu
"$HOME/.local/bin/elo-core" notify-hook --help >/dev/null
exec python3 -I -c "$1" "$2" "$3"`, "core-hooks", mergeHooks, options.enableHooks ? "yes" : "auto",
          String(Buffer.byteLength(notifyHook))], notifyHook, 10_000);
        if (installed !== "installed" && (options.enableHooks || installed !== "absent")) throw new Error();
        status.hooksInstalled = installed === "installed";
      }
      return { ...status, ok: true };
    } catch {
      // Do not expose command arguments, file contents or raw SSH errors to a renderer.
      return { ...status, error };
    }
  }
}
