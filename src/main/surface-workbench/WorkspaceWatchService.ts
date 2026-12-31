import fs from "node:fs";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { SurfaceWorkbenchEvent, SurfaceWorkspaceWatchRequest } from "../../shared/surface-workbench";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { assertSafeAbsPath } from "./LiteCodeService";

const ignored = new Set(["node_modules", "build", "dist", "out", "target", ".venv", "__pycache__", ".next"]);

export function classifyWatchPaths(rootPath: string, rawPaths: Iterable<string>): { changedPaths: string[]; gitChanged: boolean } {
  const paths = new Set<string>();
  let gitChanged = false;
  for (const raw of rawPaths) {
    if (!raw || /[\0\r\n]/u.test(raw) || raw.split("/").includes("..")) continue;
    const path = posix.resolve(rootPath, raw);
    const relative = posix.relative(rootPath, path);
    if (relative === ".." || relative.startsWith("../")) continue;
    if (relative === ".git" || relative.startsWith(".git/")) {
      if (/^\.git(?:$|\/(?:HEAD$|index$|refs(?:\/|$)))/u.test(relative)) gitChanged = true;
      continue;
    }
    if (!relative.split("/").some((part) => ignored.has(part) || part === ".git")) paths.add(path);
  }
  return { changedPaths: [...paths], gitChanged };
}

const FINGERPRINT_SCRIPT = String.raw`
cd -- "$1" || exit 1
shift
git --no-optional-locks status --porcelain=v1 -b 2>/dev/null | cksum
for file do
  stat -c '%y:%s' -- "$file" 2>/dev/null || stat -f '%Fm:%z' "$file" 2>/dev/null || echo missing
done
`;

interface Watch {
  subscribers: Map<number, string[]>;
  openFiles: string[];
  watcher?: fs.FSWatcher;
  flush?: ReturnType<typeof setTimeout>;
  timer?: ReturnType<typeof setInterval>;
  poll?: AbortController;
  status?: string;
  stamps: Map<string, string>;
}

export class WorkspaceWatchService {
  private readonly watches = new Map<string, Watch>();

  constructor(
    private readonly runner: RemoteCommandRunner,
    private readonly emit: (event: SurfaceWorkbenchEvent) => void,
  ) {}

  start(host: HostRecord, isLocal: boolean, req: SurfaceWorkspaceWatchRequest, subscriberId = 0): void {
    const rootPath = assertSafeAbsPath(req.rootPath, "workspace path");
    const hostId = req.hostId;
    const key = `${hostId}::${rootPath}`;
    const existing = this.watches.get(key);
    if (existing) {
      if (req.openFiles || !existing.subscribers.has(subscriberId)) {
        this.updateOpenFiles(hostId, rootPath, req.openFiles ?? [], subscriberId);
      }
      return;
    }
    const watch: Watch = { subscribers: new Map(), openFiles: [], stamps: new Map() };
    this.watches.set(key, watch);
    this.updateOpenFiles(hostId, rootPath, req.openFiles ?? [], subscriberId);
    const beginPolling = () => {
      if (this.watches.get(key) !== watch || watch.timer) return;
      const tick = () => this.poll(host, hostId, rootPath, watch);
      watch.timer = setInterval(tick, 4000);
      void tick();
    };
    if (!isLocal) { beginPolling(); return; }

    const pending = new Set<string>();
    let gitChanged = false;
    try {
      watch.watcher = fs.watch(rootPath, { recursive: true }, (_event, filename) => {
        const change = classifyWatchPaths(rootPath, [filename ?? rootPath]);
        if (!change.gitChanged && !change.changedPaths.length) return;
        gitChanged ||= change.gitChanged;
        for (const path of change.changedPaths) pending.add(path);
        watch.flush ??= setTimeout(() => {
          watch.flush = undefined;
          if (this.watches.get(key) === watch) {
            this.emit({ type: "workspace-fs-changed", hostId, rootPath, changedPaths: [...pending], gitChanged });
          }
          pending.clear();
          gitChanged = false;
        }, 300);
      });
      watch.watcher.on("error", () => {
        watch.watcher?.close();
        beginPolling();
      });
    } catch {
      // Recursive watches can be unavailable or exhaust the host's watch quota.
      beginPolling();
    }
  }

  private async poll(host: HostRecord, hostId: string, rootPath: string, watch: Watch): Promise<void> {
    if (watch.poll) return;
    const controller = new AbortController();
    watch.poll = controller;
    const files = watch.openFiles;
    try {
      const response = await this.runner.run(host, ["sh", "-c", FINGERPRINT_SCRIPT, "moshi-watch", rootPath, ...files],
        { signal: controller.signal, timeoutMs: 12_000 });
      if (controller.signal.aborted || response.exitCode !== 0) return;
      const [status, ...values] = response.stdout.trimEnd().split("\n");
      if (!status || values.length !== files.length) return;
      const gitChanged = watch.status !== undefined && watch.status !== status;
      watch.status = status;
      const changedPaths: string[] = [];
      files.forEach((path, index) => {
        if (!watch.openFiles.includes(path)) return;
        if (watch.stamps.has(path) && watch.stamps.get(path) !== values[index]) changedPaths.push(path);
        watch.stamps.set(path, values[index]);
      });
      if (gitChanged || changedPaths.length) this.emit({ type: "workspace-fs-changed", hostId, rootPath, changedPaths, gitChanged });
    } catch {
      // Keep the previous successful snapshot across transient SSH failures.
    } finally {
      watch.poll = undefined;
    }
  }

  updateOpenFiles(hostId: string, rootPath: string, openFiles: string[], subscriberId = 0): void {
    const root = assertSafeAbsPath(rootPath, "workspace path");
    const watch = this.watches.get(`${hostId}::${root}`);
    if (!watch) return;
    watch.subscribers.set(subscriberId, classifyWatchPaths(root, openFiles).changedPaths.slice(0, 24));
    this.mergeOpenFiles(watch);
  }

  private mergeOpenFiles(watch: Watch): void {
    watch.openFiles = [...new Set([...watch.subscribers.values()].flat())];
    for (const path of watch.stamps.keys()) if (!watch.openFiles.includes(path)) watch.stamps.delete(path);
  }

  stop(hostId: string, rootPath: string, subscriberId = 0): void {
    const key = `${hostId}::${assertSafeAbsPath(rootPath, "workspace path")}`;
    const watch = this.watches.get(key);
    if (!watch || !watch.subscribers.delete(subscriberId)) return;
    if (watch.subscribers.size) this.mergeOpenFiles(watch);
    else this.close(key, watch);
  }

  private close(key: string, watch: Watch): void {
    this.watches.delete(key);
    watch.watcher?.close();
    clearTimeout(watch.flush);
    clearInterval(watch.timer);
    watch.poll?.abort();
  }

  dispose(): void {
    for (const [key, watch] of this.watches) this.close(key, watch);
  }
}
