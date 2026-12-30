import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, mkdir, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix } from "node:path";

import type {
  HostRecord,
  PreparedRemoteFileDrag,
  RemoteFileTransferResult,
} from "../../shared/contracts";
import { REMOTE_ATTACHMENT_DIR_RELATIVE } from "../../shared/attachments";
import type { RemoteCommandRunner, RemoteFileTransport } from "../remote";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { streamFolder } from "./remote-folder-stream";
import {
  REMOTE_FILE_TRANSFER_LIMIT_BYTES, REMOTE_FOLDER_ENTRY_LIMIT, checkUploadEntry, scanUploadFolder,
  streamFolderUpload, type FolderPlan, type FolderStats, type UploadProgress,
} from "./remote-folder-upload-stream";

export { REMOTE_FILE_TRANSFER_LIMIT_BYTES, REMOTE_FOLDER_ENTRY_LIMIT };
export const PREPARED_DRAG_TTL_MS = 10 * 60 * 1_000;
const REMOTE_FOLDER_DIRECTORY_ENTRY_LIMIT = 5_000;

const DESCRIBE_REMOTE_ENTRY_SCRIPT = String.raw`
entry=$1
if [ -L "$entry" ]; then
  printf 'ERROR\tSYMBOLIC_LINK\n'
elif [ -f "$entry" ]; then
  if [ ! -r "$entry" ]; then printf 'ERROR\tNOT_READABLE\n'; exit 0; fi
  size=$(stat -c '%s' -- "$entry" 2>/dev/null || stat -f '%z' "$entry" 2>/dev/null || printf '')
  modified=$(stat -c '%Y' -- "$entry" 2>/dev/null || stat -f '%m' "$entry" 2>/dev/null || printf '0')
  printf 'OK\tfile\t%s\t%s\n' "$size" "$modified"
elif [ -d "$entry" ]; then
  if [ ! -r "$entry" ] || [ ! -x "$entry" ]; then printf 'ERROR\tNOT_READABLE\n'; exit 0; fi
  modified=$(stat -c '%Y' -- "$entry" 2>/dev/null || stat -f '%m' "$entry" 2>/dev/null || printf '0')
  printf 'OK\tdirectory\t0\t%s\n' "$modified"
else
  printf 'ERROR\tNOT_READABLE\n'
fi
`;

const LIST_REMOTE_TRANSFER_DIRECTORY_SCRIPT = String.raw`
directory=$1
if [ -L "$directory" ] || [ ! -d "$directory" ] || [ ! -r "$directory" ] || [ ! -x "$directory" ]; then
  printf 'ERROR\tNOT_READABLE\n'
  exit 0
fi
if ! cd "$directory" 2>/dev/null; then
  printf 'ERROR\tNOT_READABLE\n'
  exit 0
fi
count=0
for entry in ./* ./.[!.]* ./..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  count=$((count + 1))
  if [ "$count" -gt ${REMOTE_FOLDER_DIRECTORY_ENTRY_LIMIT} ]; then
    printf 'ERROR\tTOO_MANY_ENTRIES\n'
    exit 0
  fi
  name=${"${entry#./}"}
  if [ -L "$entry" ]; then kind=link
  elif [ -d "$entry" ]; then kind=directory
  elif [ -f "$entry" ]; then kind=file
  else kind=other
  fi
  size=$(stat -c '%s' -- "$entry" 2>/dev/null || stat -f '%z' "$entry" 2>/dev/null || printf '0')
  printf 'ENTRY\t'
  printf '%s' "$name" | base64 | tr -d '\r\n'
  printf '\t%s\t%s\n' "$kind" "$size"
done
`;

// Resolve HOME on the host, and never create, chmod or prune through a symlink.
const ATTACHMENT_ROOT = String.raw`
set -eu
unset CDPATH
umask 077
case "$HOME" in /*) ;; *) exit 1 ;; esac
cd -P "$HOME"
for part in .moshi attachments; do
  [ ! -L "$part" ] || exit 1
  mkdir -p "$part"
  cd -P "$part"
done
chmod 700 .
`;

const NEW_ATTACHMENT_BATCH = ATTACHMENT_ROOT + String.raw`
mkdir -m 700 "$1"
cd -P "$1"
pwd -P
`;

const PRUNE_ATTACHMENT_BATCHES = ATTACHMENT_ROOT + String.raw`
cutoff=$(( $(date +%s) - 604800 ))
for batch in elo-????????-????-4???-????-????????????; do
  [ -d "$batch" ] && [ ! -L "$batch" ] || continue
  printf '%s' "$batch" | grep -Eq '^elo-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' || continue
  modified=$(stat -c '%Y' -- "$batch" 2>/dev/null || stat -f '%m' "$batch" 2>/dev/null) || continue
  if [ "$modified" -lt "$cutoff" ]; then rm -rf -- "./$batch"; fi
done
`;

const PREPARE_REMOTE_UPLOAD_SCRIPT = String.raw`
directory=$1
target=$2
temporary=$3
if [ ! -d "$directory" ]; then
  printf 'ERROR\tNOT_DIRECTORY\n'
elif [ ! -w "$directory" ]; then
  printf 'ERROR\tNOT_WRITABLE\n'
elif [ -e "$target" ] || [ -L "$target" ]; then
  printf 'ERROR\tEXISTS\n'
elif [ -e "$temporary" ] || [ -L "$temporary" ]; then
  printf 'ERROR\tTEMP_EXISTS\n'
else
  printf 'OK\n'
fi
`;

const PREPARE_REMOTE_FOLDER_UPLOAD_SCRIPT = String.raw`
directory=$1
target=$2
temporary=$3
if [ ! -d "$directory" ]; then
  printf 'ERROR\tNOT_DIRECTORY\n'
elif [ ! -w "$directory" ]; then
  printf 'ERROR\tNOT_WRITABLE\n'
elif [ -e "$target" ] || [ -L "$target" ]; then
  printf 'ERROR\tEXISTS\n'
elif [ -e "$temporary" ] || [ -L "$temporary" ]; then
  printf 'ERROR\tTEMP_EXISTS\n'
elif mkdir -- "$temporary"; then
  printf 'OK\n'
  # Workbench destinations can have aliases such as /tmp on macOS. The stream
  # opens the physical path component-by-component with O_NOFOLLOW.
  (cd -P "$temporary" && pwd -P) || :
else
  printf 'ERROR\tTEMP_CREATE\n'
fi
`;

const CREATE_REMOTE_FOLDER_SCRIPT = String.raw`
directory=$1
if mkdir -p -- "$directory"; then printf 'OK\n'; else printf 'ERROR\tCREATE\n'; fi
`;

const FINISH_REMOTE_UPLOAD_SCRIPT = String.raw`
temporary=$1
target=$2
if [ -L "$temporary" ] || [ ! -f "$temporary" ]; then
  printf 'ERROR\tMISSING_TEMP\n'
elif [ -e "$target" ] || [ -L "$target" ]; then
  printf 'ERROR\tEXISTS\n'
elif ln "$temporary" "$target" 2>/dev/null; then
  rm -f -- "$temporary"
  printf 'OK\n'
else
  printf 'ERROR\tFINALIZE\n'
fi
`;

const FINISH_REMOTE_FOLDER_UPLOAD_SCRIPT = String.raw`
temporary=$1
target=$2
if [ -L "$temporary" ] || [ ! -d "$temporary" ]; then
  printf 'ERROR\tMISSING_TEMP\n'
elif [ -e "$target" ] || [ -L "$target" ]; then
  printf 'ERROR\tEXISTS\n'
else
  # GNU mv can atomically refuse a late-arriving target. BSD mv has no -T,
  # so use it only as a fallback after checking the target again.
  if mv -T -n -- "$temporary" "$target" 2>/dev/null; then
    if [ -d "$temporary" ]; then printf 'ERROR\tEXISTS\n'; else printf 'OK\n'; fi
  elif [ -e "$target" ] || [ -L "$target" ]; then
    printf 'ERROR\tEXISTS\n'
  else
    # BSD mv can move the temporary folder *inside* a target that appears
    # between the check and rename. Verify the directory identity, and clean
    # up only our own moved temporary folder if that race occurred.
    folder_id() { stat -c '%d:%i' -- "$1" 2>/dev/null || stat -f '%d:%i' "$1" 2>/dev/null || printf ''; }
    identity=$(folder_id "$temporary")
    if [ -z "$identity" ] || ! mv -n -- "$temporary" "$target"; then
      printf 'ERROR\tFINALIZE\n'
    elif [ -d "$temporary" ]; then
      printf 'ERROR\tEXISTS\n'
    elif [ "$identity" = "$(folder_id "$target")" ]; then
      printf 'OK\n'
    else
      nested="$target/${"${temporary##*/}"}"
      if [ "$identity" = "$(folder_id "$nested")" ]; then rm -rf -- "$nested"; fi
      printf 'ERROR\tEXISTS\n'
    fi
  fi
fi
`;

const REMOVE_REMOTE_TEMP_SCRIPT = String.raw`
temporary=$1
case "$temporary" in
  */.moshi-hub-upload-*.part) rm -rf -- "$temporary" ;;
esac
`;

interface RemoteEntryDescription {
  remotePath: string;
  name: string;
  size: number;
  kind: "file" | "directory";
  modifiedAt?: string;
}

interface PreparedDragFile extends PreparedRemoteFileDrag {
  localPath: string;
}

interface RemoteTreeEntry {
  name: string;
  kind: "file" | "directory" | "link" | "other";
  size: number;
}

interface FolderLimits {
  maximumBytes: number;
  maximumEntries?: number;
  maximumDepth?: number;
}

function reserveEntry(
  entry: RemoteTreeEntry,
  depth: number,
  progress: { count: number; size: number },
  limits?: FolderLimits,
) {
  const entryLimit = Math.min(limits?.maximumEntries ?? REMOTE_FOLDER_ENTRY_LIMIT, REMOTE_FOLDER_ENTRY_LIMIT);
  if (++progress.count > entryLimit || limits?.maximumDepth !== undefined && depth > limits.maximumDepth) {
    throw new Error(`Folder exceeds the ${entryLimit} entry or directory depth transfer limit`);
  }
  const { name, kind, size } = entry;
  if (kind === "link") throw new Error(`Folder contains a symbolic link: ${name}`);
  if (kind === "other") throw new Error(`Folder contains an unsupported entry: ${name}`);
  if (kind === "file") {
    assertTransferSize(size);
    progress.size += size;
    if (!Number.isSafeInteger(progress.size)) throw new Error("Folder transfer size is too large");
    if (limits && progress.size > limits.maximumBytes) throw new Error("手机文件夹传输上限为 64 MB");
  }
  return { name, kind, size };
}

export class RemoteFileTransferService {
  private readonly preparedDragFiles = new Map<string, PreparedDragFile>();
  private readonly preparedDragTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cacheReady?: Promise<void>;
  private readonly lastPrune = new Map<string, number>();

  constructor(
    private readonly runner: RemoteCommandRunner & Partial<RemoteProcessSpawner>,
    private readonly transport: RemoteFileTransport,
    private readonly cacheDirectory: string,
  ) {}

  async upload(
    host: HostRecord,
    localPath: string,
    remoteDirectory: string,
    signal?: AbortSignal,
  ): Promise<RemoteFileTransferResult> {
    signal?.throwIfAborted();
    const safeLocalPath = requiredLocalAbsolutePath(localPath, "upload path");
    const safeRemoteDirectory = requiredRemoteAbsolutePath(remoteDirectory, "upload directory");
    const local = await lstat(safeLocalPath).catch(() => undefined);
    signal?.throwIfAborted();
    if (!local || local.isSymbolicLink()) throw new Error("Symbolic links cannot be uploaded");
    if (local.isFile()) {
      return this.uploadFile(host, safeLocalPath, safeRemoteDirectory, local.size, signal);
    }
    if (local.isDirectory()) return this.uploadFolder(host, safeLocalPath, safeRemoteDirectory, signal);
    throw new Error("Only regular local files and folders can be uploaded");
  }

  async uploadAttachment(
    host: HostRecord, localPath: string, options: { signal?: AbortSignal; onProgress?: UploadProgress } = {},
  ): Promise<RemoteFileTransferResult & Partial<FolderStats>> {
    const { signal, onProgress } = options;
    signal?.throwIfAborted();
    const source = requiredLocalAbsolutePath(localPath, "attachment path").replace(/\/+$/u, "");
    requiredLeafName(basename(source));
    const local = await lstat(source);
    if (!local.isFile() && !local.isDirectory()) throw new Error("只能上传普通文件或文件夹");
    if (local.isFile()) assertTransferSize(local.size);
    const plan = local.isDirectory() ? await scanUploadFolder(source, "attachment", signal) : undefined;
    signal?.throwIfAborted();
    const batch = `elo-${randomUUID()}`;
    const result = await this.runner.run(host, ["sh", "-c", NEW_ATTACHMENT_BATCH, "moshi-attachment-batch", batch],
      { timeoutMs: 20_000, signal });
    signal?.throwIfAborted();
    const directory = requiredRemoteAbsolutePath(result.stdout.replace(/\r?\n$/u, ""), "attachment directory");
    if (result.exitCode !== 0 || !directory.endsWith(`/${REMOTE_ATTACHMENT_DIR_RELATIVE}/${batch}`)) {
      throw new Error("无法创建远端附件目录");
    }
    if (Date.now() - (this.lastPrune.get(host.id) ?? 0) > 24 * 60 * 60 * 1000) {
      this.lastPrune.set(host.id, Date.now());
      void this.runner.run(host, ["sh", "-c", PRUNE_ATTACHMENT_BATCHES, "moshi-attachment-prune"],
        { timeoutMs: 30_000 }).catch(() => undefined);
    }
    if (plan) {
      const uploaded = await this.uploadFolder(host, source, directory, signal, plan, onProgress);
      return { ...uploaded, ...plan.stats };
    }
    onProgress?.(0, local.size, 0, 1);
    const uploaded = await this.uploadFile(host, source, directory, local.size, signal,
      (sent, total) => onProgress?.(sent, total, 0, 1), local);
    onProgress?.(local.size, local.size, 1, 1);
    return uploaded;
  }

  async download(
    host: HostRecord,
    remotePath: string,
    localPath: string,
    limits?: FolderLimits & { fileOnly: boolean },
    signal?: AbortSignal,
  ): Promise<RemoteFileTransferResult> {
    signal?.throwIfAborted();
    const description = await this.describe(host, remotePath, signal);
    signal?.throwIfAborted();
    if (limits && (description.size > limits.maximumBytes || limits.fileOnly && description.kind !== "file")) {
      throw new Error("手机暂支持下载 64 MB 以内的单个文件。");
    }
    const safeLocalPath = requiredLocalAbsolutePath(localPath, "download destination");
    if (description.kind === "file") {
      await this.downloadFile(host, description, safeLocalPath, signal);
      return transferResult(description);
    }
    return this.downloadFolder(host, description, safeLocalPath, limits, signal);
  }

  async prepareDrag(host: HostRecord, remotePath: string): Promise<PreparedRemoteFileDrag> {
    await this.ensureDragCacheReady();
    const description = await this.describe(host, remotePath);
    const token = randomUUID();
    const directory = join(this.cacheDirectory, token);
    const localPath = join(directory, requiredLeafName(description.name));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await this.download(host, description.remotePath, localPath);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    const prepared: PreparedDragFile = {
      token,
      ...transferResult(description),
      localPath,
    };
    this.preparedDragFiles.set(token, prepared);
    this.schedulePreparedDragCleanup(token);
    return publicPreparedDrag(prepared);
  }

  preparedLocalPath(token: string): string | undefined {
    return this.preparedDragFiles.get(requiredToken(token))?.localPath;
  }

  async releasePreparedDrag(token: string): Promise<void> {
    const safeToken = requiredToken(token);
    const timer = this.preparedDragTimers.get(safeToken);
    if (timer) clearTimeout(timer);
    this.preparedDragTimers.delete(safeToken);
    const prepared = this.preparedDragFiles.get(safeToken);
    this.preparedDragFiles.delete(safeToken);
    if (prepared) await rm(dirname(prepared.localPath), { recursive: true, force: true });
  }

  async dispose(): Promise<void> {
    for (const timer of this.preparedDragTimers.values()) clearTimeout(timer);
    this.preparedDragTimers.clear();
    this.preparedDragFiles.clear();
    await rm(this.cacheDirectory, { recursive: true, force: true });
  }

  private async ensureDragCacheReady(): Promise<void> {
    if (!this.cacheReady) {
      this.cacheReady = rm(this.cacheDirectory, { recursive: true, force: true })
        .then(async () => {
          await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
        });
    }
    await this.cacheReady;
  }

  private schedulePreparedDragCleanup(token: string): void {
    const timer = setTimeout(() => {
      void this.releasePreparedDrag(token).catch(() => undefined);
    }, PREPARED_DRAG_TTL_MS);
    timer.unref?.();
    this.preparedDragTimers.set(token, timer);
  }

  private async uploadFile(
    host: HostRecord,
    localPath: string,
    remoteDirectory: string,
    size: number,
    signal?: AbortSignal,
    onProgress?: (sent: number, total: number) => void,
    original?: Stats,
  ): Promise<RemoteFileTransferResult> {
    assertTransferSize(size);
    const name = requiredLeafName(basename(localPath));
    const remotePath = posix.join(remoteDirectory, name);
    const temporaryPath = posix.join(remoteDirectory, `.moshi-hub-upload-${randomUUID()}.part`);
    await this.prepareRemoteUpload(host, remoteDirectory, remotePath, temporaryPath, false, signal);
    try {
      signal?.throwIfAborted();
      const entry = original && {
        localPath, relativePath: name, kind: "file" as const, size, ino: original.ino, dev: original.dev, mtimeMs: original.mtimeMs,
      };
      if (entry) await checkUploadEntry(entry);
      signal?.throwIfAborted();
      await this.transport.uploadFile(host, localPath, temporaryPath, { signal, ...(onProgress ? { onProgress } : {}) });
      signal?.throwIfAborted();
      if (entry) await checkUploadEntry(entry);
      signal?.throwIfAborted();
      const finished = await this.runner.run(
        host,
        ["sh", "-c", FINISH_REMOTE_UPLOAD_SCRIPT, "moshi-hub-upload-finish", temporaryPath, remotePath],
        { timeoutMs: 20_000, signal },
      );
      assertUploadResponse(finished.stdout);
    } catch (error) {
      await this.removeRemoteTemporary(host, temporaryPath);
      throw error;
    }
    return { remotePath, name, size, kind: "file" };
  }

  private async uploadFolderEntries(
    host: HostRecord, temporary: string, plan: FolderPlan, signal?: AbortSignal, onProgress?: UploadProgress,
  ): Promise<void> {
    const { entries, stats } = plan;
    let sent = 0;
    let processed = 0;
    const report = (bytes = 0) => onProgress?.(sent + bytes, stats.sizeBytes, processed, entries.length);
    report();
    for (const entry of entries) {
      signal?.throwIfAborted();
      await checkUploadEntry(entry);
      signal?.throwIfAborted();
      const target = posix.join(temporary, entry.relativePath);
      if (entry.kind === "directory") {
        const created = await this.runner.run(
          host, ["sh", "-c", CREATE_REMOTE_FOLDER_SCRIPT, "moshi-hub-upload-mkdir", target],
          { timeoutMs: 20_000, signal },
        );
        assertUploadResponse(created.stdout);
      } else {
        await this.transport.uploadFile(host, entry.localPath, target, { signal, ...(onProgress ? { onProgress: report } : {}) });
        signal?.throwIfAborted();
        await checkUploadEntry(entry);
        sent += entry.size;
      }
      processed++;
      report();
    }
  }

  private async uploadFolder(
    host: HostRecord,
    localPath: string,
    remoteDirectory: string,
    signal?: AbortSignal,
    attachmentPlan?: FolderPlan,
    onProgress?: UploadProgress,
  ): Promise<RemoteFileTransferResult> {
    signal?.throwIfAborted();
    const name = requiredLeafName(basename(localPath));
    const plan = attachmentPlan ?? await scanUploadFolder(localPath, "workbench", signal);
    const size = plan.stats.sizeBytes;
    const remotePath = posix.join(remoteDirectory, name);
    const temporaryPath = posix.join(remoteDirectory, `.moshi-hub-upload-${randomUUID()}.part`);
    const physicalPath = await this.prepareRemoteUpload(host, remoteDirectory, remotePath, temporaryPath, true, signal);
    try {
      // Attachments always use the verified batch directory. Existing workbench uploads
      // retain their strict manifest (including hidden files) and fallback for deeper trees.
      const destination = attachmentPlan ? temporaryPath : physicalPath;
      const streamed = destination && plan.streamable && this.runner.spawnStream && await streamFolderUpload(
        this.runner.spawnStream.bind(this.runner), host, destination, plan, signal, onProgress,
      );
      if (!streamed) await this.uploadFolderEntries(host, temporaryPath, plan, signal, onProgress);
      signal?.throwIfAborted();
      const finished = await this.runner.run(
        host,
        [
          "sh",
          "-c",
          FINISH_REMOTE_FOLDER_UPLOAD_SCRIPT,
          "moshi-hub-upload-folder-finish",
          temporaryPath,
          remotePath,
        ],
        { timeoutMs: 60_000, signal },
      );
      assertUploadResponse(finished.stdout);
    } catch (error) {
      await this.removeRemoteTemporary(host, temporaryPath);
      throw error;
    }
    return { remotePath, name, size, kind: "directory" };
  }

  private async prepareRemoteUpload(
    host: HostRecord,
    directory: string,
    target: string,
    temporary: string,
    folder: boolean,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    signal?.throwIfAborted();
    const prepared = await this.runner.run(
      host,
      [
        "sh",
        "-c",
        folder ? PREPARE_REMOTE_FOLDER_UPLOAD_SCRIPT : PREPARE_REMOTE_UPLOAD_SCRIPT,
        "moshi-hub-upload-prepare",
        directory,
        target,
        temporary,
      ],
      // The folder command creates our staging directory. Wait for its ownership
      // check before reacting to cancellation so cleanup can safely remove it.
      { timeoutMs: 20_000, signal: folder ? undefined : signal },
    );
    const [status, physical] = prepared.stdout.split("\n");
    assertUploadResponse(status);
    return physical?.startsWith("/") && posix.basename(physical) === posix.basename(temporary) ? physical : undefined;
  }

  private async downloadFile(
    host: HostRecord,
    description: RemoteEntryDescription,
    localPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await assertLocalTargetMissing(localPath);
    await mkdir(dirname(localPath), { recursive: true, mode: 0o700 });
    const temporaryPath = join(dirname(localPath), `.moshi-hub-download-${randomUUID()}.part`);
    try {
      signal?.throwIfAborted();
      await this.transport.downloadFile(host, description.remotePath, temporaryPath, { signal });
      signal?.throwIfAborted();
      const downloaded = await lstat(temporaryPath);
      if (!downloaded.isFile() || downloaded.size !== description.size) {
        throw new Error("Remote file changed while it was being downloaded");
      }
      await link(temporaryPath, localPath).catch((error: unknown) => {
        if (isNodeError(error) && error.code === "EEXIST") {
          throw new Error("A local entry with this name already exists");
        }
        throw error;
      });
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }

  private async downloadFolder(
    host: HostRecord,
    description: RemoteEntryDescription,
    localPath: string,
    limits?: FolderLimits,
    signal?: AbortSignal,
  ): Promise<RemoteFileTransferResult> {
    await assertLocalTargetMissing(localPath);
    await mkdir(dirname(localPath), { recursive: true, mode: 0o700 });
    const temporaryPath = join(dirname(localPath), `.moshi-hub-download-${randomUUID()}.part`);
    await mkdir(temporaryPath, { mode: 0o700 });
    const progress = { count: 0, size: 0 };
    try {
      const streamed = this.runner.spawnStream && await streamFolder(
        this.runner.spawnStream.bind(this.runner), host, description.remotePath, temporaryPath,
        (line, depth, count) => {
          if (count > REMOTE_FOLDER_DIRECTORY_ENTRY_LIMIT) {
            throw new Error(`Remote directory exceeds ${REMOTE_FOLDER_DIRECTORY_ENTRY_LIMIT} entries`);
          }
          const [entry] = parseRemoteTransferDirectory(line);
          if (!entry || entry.kind === "directory" && entry.size !== 0) throw new Error("Invalid remote folder entry");
          return reserveEntry(entry, depth, progress, limits);
        }, signal,
      );
      if (!streamed) {
        await this.downloadFolderContents(host, description.remotePath, temporaryPath, progress, limits, signal);
      }
      signal?.throwIfAborted();
      await assertLocalTargetMissing(localPath);
      await rename(temporaryPath, localPath).catch((error: unknown) => {
        if (isNodeError(error) && (error.code === "EEXIST" || error.code === "ENOTEMPTY")) {
          throw new Error("A local entry with this name already exists");
        }
        throw error;
      });
    } finally {
      await rm(temporaryPath, { recursive: true, force: true });
    }
    return { ...transferResult(description), size: progress.size };
  }

  private async downloadFolderContents(
    host: HostRecord,
    remoteDirectory: string,
    localDirectory: string,
    progress: { count: number; size: number },
    limits?: FolderLimits,
    signal?: AbortSignal,
    depth = 0,
  ): Promise<void> {
    const entries = await this.listRemoteTransferDirectory(host, remoteDirectory, signal);
    for (const entry of entries) {
      signal?.throwIfAborted();
      reserveEntry(entry, depth + 1, progress, limits);
      const remotePath = posix.join(remoteDirectory, entry.name);
      const localPath = join(localDirectory, entry.name);
      const current = await this.describe(host, remotePath, signal);
      if (current.kind !== entry.kind || (current.kind === "file" && current.size !== entry.size)) {
        throw new Error(`Remote entry changed while it was being downloaded: ${entry.name}`);
      }
      if (entry.kind === "directory") {
        await mkdir(localPath, { mode: 0o700 });
        await this.downloadFolderContents(host, remotePath, localPath, progress, limits, signal, depth + 1);
      } else {
        await assertLocalTargetMissing(localPath);
        signal?.throwIfAborted();
        await this.transport.downloadFile(host, remotePath, localPath, { signal });
        signal?.throwIfAborted();
        const downloaded = await lstat(localPath);
        if (!downloaded.isFile() || downloaded.size !== current.size) {
          throw new Error(`Remote file changed while it was being downloaded: ${entry.name}`);
        }
      }
    }
  }

  private async describe(host: HostRecord, remotePath: string, signal?: AbortSignal): Promise<RemoteEntryDescription> {
    // A trailing slash would make the shell's -L follow the last component.
    const safeRemotePath = requiredRemoteAbsolutePath(remotePath, "download path").replace(/\/$/u, "");
    if (!safeRemotePath) throw new Error("Invalid remote download path");
    const result = await this.runner.run(
      host,
      ["sh", "-c", DESCRIBE_REMOTE_ENTRY_SCRIPT, "moshi-hub-download-describe", safeRemotePath],
      { timeoutMs: 20_000, signal },
    );
    return parseRemoteDescription(safeRemotePath, result.stdout);
  }

  private async listRemoteTransferDirectory(
    host: HostRecord,
    remoteDirectory: string,
    signal?: AbortSignal,
  ): Promise<RemoteTreeEntry[]> {
    const result = await this.runner.run(
      host,
      [
        "sh",
        "-c",
        LIST_REMOTE_TRANSFER_DIRECTORY_SCRIPT,
        "moshi-hub-download-list",
        remoteDirectory,
      ],
      { timeoutMs: 20_000, signal },
    );
    return parseRemoteTransferDirectory(result.stdout);
  }

  private async removeRemoteTemporary(host: HostRecord, path: string): Promise<void> {
    await this.runner.run(
      host,
      ["sh", "-c", REMOVE_REMOTE_TEMP_SCRIPT, "moshi-hub-upload-cleanup", path],
      { timeoutMs: 20_000 },
    ).catch(() => undefined);
  }
}

export function parseRemoteDescription(remotePath: string, source: string): RemoteEntryDescription {
  const [status, kind, sizeText, modifiedText] = source.trimEnd().split("\t");
  if (status === "ERROR") {
    if (kind === "SYMBOLIC_LINK") throw new Error("Symbolic links cannot be downloaded");
    throw new Error("Remote entry does not exist or is not readable");
  }
  if (status !== "OK" || (kind !== "file" && kind !== "directory")) {
    throw new Error("Remote entry returned an invalid transfer response");
  }
  const size = Number(sizeText);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Remote entry size is invalid");
  if (kind === "file") assertTransferSize(size);
  const modifiedSeconds = Number(modifiedText);
  const modifiedAt = Number.isSafeInteger(modifiedSeconds) && modifiedSeconds > 0
    ? new Date(modifiedSeconds * 1_000).toISOString()
    : undefined;
  return {
    remotePath,
    name: requiredLeafName(posix.basename(remotePath)),
    size,
    kind,
    ...(modifiedAt ? { modifiedAt } : {}),
  };
}

export function parseRemoteTransferDirectory(source: string): RemoteTreeEntry[] {
  const entries: RemoteTreeEntry[] = [];
  for (const line of source.trimEnd().split("\n")) {
    if (!line) continue;
    const [marker, encodedName, kind, sizeText] = line.split("\t");
    if (marker === "ERROR") {
      if (encodedName === "TOO_MANY_ENTRIES") {
        throw new Error(`Remote directory exceeds ${REMOTE_FOLDER_DIRECTORY_ENTRY_LIMIT} entries`);
      }
      throw new Error("Remote directory does not exist or is not readable");
    }
    if (
      marker !== "ENTRY"
      || !encodedName
      || (kind !== "file" && kind !== "directory" && kind !== "link" && kind !== "other")
    ) {
      throw new Error("Remote directory returned an invalid transfer response");
    }
    const name = decodeRemoteName(encodedName);
    if (!/^\d+$/u.test(sizeText)) throw new Error("Remote entry size is invalid");
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Remote entry size is invalid");
    entries.push({ name, kind, size });
  }
  return entries;
}

function assertUploadResponse(source: string): void {
  const [status, reason] = source.trimEnd().split("\t");
  if (status === "OK") return;
  if (reason === "EXISTS") throw new Error("A remote entry with this name already exists");
  if (reason === "NOT_DIRECTORY") throw new Error("Remote upload directory does not exist");
  if (reason === "NOT_WRITABLE") throw new Error("Remote upload directory is not writable");
  throw new Error("Remote upload could not be completed");
}

function assertTransferSize(size: number): void {
  if (size > REMOTE_FILE_TRANSFER_LIMIT_BYTES) {
    throw new Error("File exceeds the 4 GB transfer limit");
  }
}

async function assertLocalTargetMissing(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error("A local entry with this name already exists");
}

function requiredRemoteAbsolutePath(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !value.startsWith("/")
    || value.length > 4_096
    || /[\0\r\n]/u.test(value)
    || posix.normalize(value) !== value
  ) {
    throw new Error(`Invalid remote ${label}`);
  }
  return value;
}

function requiredLocalAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.length > 4_096 || /[\0\r\n]/u.test(value)) {
    throw new Error(`Invalid local ${label}`);
  }
  return value;
}

function requiredLeafName(value: string): string {
  if (
    !value
    || value === "."
    || value === ".."
    || value.includes("/")
    || (process.platform === "win32" && /[\\:]/u.test(value))
    || /[\0\r\n]/u.test(value)
  ) {
    throw new Error("File name is invalid");
  }
  return value;
}

function requiredToken(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/iu.test(value)) {
    throw new Error("Prepared file token is invalid");
  }
  return value;
}

function publicPreparedDrag(value: PreparedDragFile): PreparedRemoteFileDrag {
  return {
    token: value.token,
    remotePath: value.remotePath,
    name: value.name,
    size: value.size,
    kind: value.kind,
  };
}

function transferResult(value: RemoteEntryDescription): RemoteFileTransferResult {
  return {
    remotePath: value.remotePath,
    name: value.name,
    size: value.size,
    kind: value.kind,
  };
}

function decodeRemoteName(value: string): string {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new Error("Remote entry name is not valid base64");
  }
  // A leading U+FEFF is part of the filename, not a text encoding signature.
  const bytes = Buffer.from(value, "base64");
  const name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!Buffer.from(name).equals(bytes)) throw new Error("Invalid UTF-8 in remote entry name");
  return requiredLeafName(name);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}
