import { createHash } from "node:crypto";
import type { HostRecord } from "../../../shared/contracts";
import { SHELL_MOSHI_HOME } from "../../../shared/moshi-paths";
import type { RemoteCommandRunner } from "../../remote";
import startScript from "./start.sh?raw";
import zshenv from "./zshenv.zsh?raw";
import bashrc from "./bashrc.bash?raw";

/** The files a host gets, by path under its version directory. */
export const shellIntegrationFiles: Readonly<Record<string, string>> = {
  start: startScript,
  "zsh/.zshenv": zshenv,
  bashrc,
};

/** Changes with the files, so an updated Moshi never runs a host's older copy. */
export const shellIntegrationVersion = createHash("sha256")
  .update(Object.entries(shellIntegrationFiles).map(([path, content]) => `${path}\0${content}`).join("\0"))
  .digest("hex")
  .slice(0, 12);

/** Where the launcher sits on a host, for a remote shell to expand. */
export const shellLauncherPath = `${SHELL_MOSHI_HOME}/shell/${shellIntegrationVersion}/start`;

/**
 * Writes the files to a temporary directory and renames it into place, so a shell never starts
 * from a half-written copy; a directory already there is kept.
 */
const INSTALL_SCRIPT = String.raw`
umask 077
root="${SHELL_MOSHI_HOME}/shell"
final="$root/$1"
shift
[ -r "$final/start" ] && exit 0
mkdir -p "$root" || exit 1
work=$(mktemp -d "$root/.install.XXXXXX") || exit 1
while [ $# -ge 2 ]; do
  mkdir -p "$work/$(dirname -- "$1")" && printf '%s' "$2" > "$work/$1" || { rm -rf "$work"; exit 1; }
  shift 2
done
mv "$work" "$final" 2>/dev/null || rm -rf "$work"
[ -r "$final/start" ]
`;

/** Puts the shell integration on each host once per Moshi version, before a shell starts there. */
export class ShellIntegrationInstaller {
  private readonly installed = new Map<string, Promise<boolean>>();

  constructor(private readonly runner: RemoteCommandRunner) {}

  /** Resolves false when the host could not take it: shells then start as they always did. */
  ensure(host: HostRecord): Promise<boolean> {
    const key = `${host.id}\0${host.address}\0${host.username}\0${shellIntegrationVersion}`;
    let pending = this.installed.get(key);
    if (!pending) {
      const args = Object.entries(shellIntegrationFiles).flatMap(([path, content]) => [path, content]);
      pending = this.runner
        .run(host, ["sh", "-c", INSTALL_SCRIPT, "moshi-shell-install", shellIntegrationVersion, ...args], { timeoutMs: 15_000 })
        .then(() => true, () => false);
      this.installed.set(key, pending);
      // A failure is not remembered: the next shell tries again.
      void pending.then((ok) => { if (!ok) this.installed.delete(key); });
    }
    return pending;
  }
}
