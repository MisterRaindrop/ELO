import { createHash } from "node:crypto";
import type { AppSnapshot, HostRecord, SessionRecord, TaskRecord } from "../../shared/contracts";
import { hostConnectionKey } from "../../shared/session-keeper";
import { isValidUplinkHostId, type HostBinding } from "../../shared/uplink/contracts";
import { createMobileTextRedactor } from "../mobile/mobile-credential-text";
import { parseMobileProjectId } from "../mobile/mobile-project-id";
import { targetSignature } from "./host-binding";
import { wireId, type HostUplinkStore } from "./host-uplink-store";

export interface HostTaskProjectionV1 {
  v: 1;
  spaceId: string;
  updatedAt: string;
  hostId: string;
  stages: { id: string; title: string }[];
  tasks: {
    id: string; title: string; stageID: string; sessionID: string; sessionIds: string[];
    assistant: string; updatedAt: string; note: string; needsAttention: boolean; completed: boolean;
    priority: TaskRecord["priority"]; repo: string; directory: string; branch: string;
  }[];
}

const redact = createMobileTextRedactor();
const privateText = /(?:^|\s)(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-\S+)\s|(?:^|\s)(?:export\s+)?[A-Z_][A-Z0-9_]*=|^(?:user|assistant|system):\s|--(?:password|token|api-key)\s+\S/imu;
function metadata(value?: string, limit = 512): string {
  if (typeof value !== "string" || !value) return "";
  // Free text can itself be a pasted environment, key, transcript or credential-bearing URL.
  if (value.length > 16_384 || privateText.test(value)) return "";
  return redact(value).slice(0, limit);
}

export function currentWorktree(host: HostRecord, session: SessionRecord) {
  const origin = session.worktree;
  return !origin?.connectionKey || origin.connectionKey === hostConnectionKey(host) ? origin : undefined;
}

export function buildHostTaskProjection(
  snapshot: AppSnapshot, binding: HostBinding, updatedAt = new Date().toISOString(),
): HostTaskProjectionV1 {
  const { localHostId } = binding;
  const entry = snapshot.hosts.find(({ host }) => host.id === localHostId);
  const sessions = new Map<string, SessionRecord>();
  const ambiguous = new Set<string>();
  for (const { host, sessions: records } of snapshot.hosts) {
    for (const session of records) {
      if (host.id !== localHostId || session.hostId !== host.id) ambiguous.add(session.id);
      else sessions.set(session.id, session);
    }
  }
  const tasks: HostTaskProjectionV1["tasks"] = [];
  // TaskStore links by sessionId. Never infer ownership from a bare repository name
  // or a path that can be identical on several hosts.
  for (const task of snapshot.tasks) {
    const explicitHost = "hostId" in task ? task.hostId : undefined;
    const session = task.sessionId && !ambiguous.has(task.sessionId) ? sessions.get(task.sessionId) : undefined;
    const project = parseMobileProjectId(task.repo);
    const scoped = project?.kind === "host" ? project : undefined;
    if (explicitHost && explicitHost !== localHostId) continue;
    if (task.sessionId && !session) continue;
    if (!session && !explicitHost && scoped?.hostId !== localHostId) continue;
    if (scoped && scoped.hostId !== localHostId) continue;
    const worktree = entry && session && currentWorktree(entry.host, session);
    const sessionID = metadata(session?.id);
    const sessionIds = sessionID ? [sessionID] : [];
    // The UDS gateway discovers tmux sessions by name, while Desktop uses manual:<host>:<id>.
    if (session?.provider === "tmux" && !session.cloud) {
      const name = metadata(session.remoteSessionId);
      if (name && !sessionIds.includes("tmux:" + name)) sessionIds.push("tmux:" + name);
    }
    tasks.push({
      id: metadata(task.id), title: metadata(task.title), stageID: metadata(task.stage), sessionID, sessionIds,
      assistant: metadata(session?.agentType), updatedAt: new Date(task.updatedAt).toISOString(),
      note: metadata(task.description, 2048), needsAttention: session?.runtimeState === "waiting",
      completed: task.completed === true, priority: task.priority,
      repo: metadata(scoped?.path ?? task.repo ?? worktree?.repo, 4096),
      directory: metadata(session?.cwd ?? worktree?.path ?? scoped?.path, 4096), branch: metadata(worktree?.branch),
    });
  }
  const projection: HostTaskProjectionV1 = {
    v: 1, spaceId: binding.spaceId, updatedAt, hostId: wireId(binding.uplinkHostId),
    stages: snapshot.stages.map((stage) => ({
      id: metadata(stage.id), title: metadata(snapshot.language === "en" ? stage.labelEn : stage.labelZh),
    })),
    tasks,
  };
  // Core rejects the entire file above 2 MiB. Drop the oldest notes first,
  // retaining board order and as many complete task rows as possible.
  const limit = 2 * 1024 * 1024;
  let size = Buffer.byteLength(JSON.stringify(projection));
  if (size > limit) {
    const oldest = [...tasks].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const task of oldest) {
      if (size <= limit) break;
      size -= Buffer.byteLength(JSON.stringify(task.note)) - 2;
      task.note = "";
    }
    const omitted = new Set<typeof tasks[number]>();
    for (const task of oldest) {
      if (size <= limit) break;
      size -= Buffer.byteLength(JSON.stringify(task)) + 1;
      omitted.add(task);
    }
    projection.tasks = tasks.filter((task) => !omitted.has(task));
  }
  return projection;
}

// Send the JSON only on stdin. An interrupted SSH stream must not replace a good file.
export const writeProjectionScript = `set -eu
umask 077
dir="$HOME/.moshi/state"
test ! -L "$HOME/.moshi" && test ! -L "$dir" || exit 1
mkdir -p "$dir"
tmp=$(mktemp "$dir/.host-tasks.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
test "$(wc -c < "$tmp")" -eq "$1"
chmod 0600 "$tmp"
test ! -d "$dir/host-tasks.json"
mv -f "$tmp" "$dir/host-tasks.json"`;

interface ProjectionOptions {
  store: HostUplinkStore;
  snapshot(): AppSnapshot | undefined;
  available(): boolean;
  isLocalHost(host: HostRecord): boolean;
  write(host: HostRecord, binding: HostBinding, json: string): Promise<void>;
}

interface Slot {
  timer?: NodeJS.Timeout;
  firstChange?: number;
  busy?: boolean;
  again?: boolean;
  lastHash?: string;
}

/** Only successful writes advance the hash. A newer snapshot cannot overtake an in-flight write. */
export class HostTaskProjectionSync {
  private readonly slots = new Map<string, Slot>();
  private disposed = false;

  constructor(private readonly options: ProjectionOptions) {}

  schedule(onlyHostId?: string) {
    // A snapshot provider can be unavailable during startup or shutdown. No
    // scheduling error may escape through a host save or a coordinator listener.
    try { this.enqueue(onlyHostId); } catch { /* Retry with the next snapshot. */ }
  }

  private enqueue(onlyHostId?: string) {
    if (this.disposed || !this.options.available()) return;
    const snapshot = this.options.snapshot();
    if (!snapshot) return;
    for (const { host } of snapshot.hosts) {
      if ((onlyHostId && host.id !== onlyHostId) || !this.options.store.getCachedUplinkHostId(host.id)) continue;
      const slot: Slot = this.slots.get(host.id) ?? {};
      this.slots.set(host.id, slot);
      clearTimeout(slot.timer);
      slot.firstChange ??= Date.now();
      // Terminal state can change continuously. Bound the debounce delay in that case.
      const delay = Math.max(0, Math.min(3000, slot.firstChange + 10_000 - Date.now()));
      slot.timer = setTimeout(() => {
        slot.firstChange = undefined;
        slot.timer = undefined;
        void this.flush(host.id, slot);
      }, delay);
      slot.timer.unref?.();
    }
  }

  private async flush(id: string, slot: Slot) {
    if (slot.busy) { slot.again = true; return; }
    slot.busy = true;
    slot.again = false;
    try {
      const { store, snapshot, isLocalHost, write, available } = this.options;
      const { bindings, space, pendingOps } = await store.read();
      const binding = bindings.find((candidate) => candidate.localHostId === id);
      const source = snapshot();
      const entry = source?.hosts.find((entry) => entry.host.id === id);
      if (this.disposed || !available() || !source || !entry || entry.runtimeState === "disconnected") return;
      const { host } = entry;
      if (isLocalHost(host) || (host.autoConnect === false && entry.runtimeState !== "online") ||
          !binding || !isValidUplinkHostId(binding.uplinkHostId) || !space?.enabled || !space.clientId ||
          binding.spaceId !== space.spaceId || binding.relayUrl !== space.relayUrl ||
          binding.bindingRevision !== store.registry.getRevision(id) || targetSignature(binding.boundTarget) !== targetSignature(host) ||
          pendingOps.some((op) => op.localHostId === id && op.bindingRevision === binding.bindingRevision)) return;
      const projection = buildHostTaskProjection(source, binding);
      const hash = createHash("sha256").update(JSON.stringify([
        binding.bindingId, binding.bindingRevision, { ...projection, updatedAt: undefined },
      ])).digest("hex");
      if (slot.lastHash === hash) return;
      await write(host, binding, JSON.stringify(projection));
      slot.lastHash = hash;
    } catch {
      // Retry on the next edit, reconnection or wake. Never log task text or SSH errors.
      slot.lastHash = undefined;
    } finally {
      slot.busy = false;
      if (slot.again && !slot.timer && !this.disposed) {
        void this.flush(id, slot);
      }
    }
  }

  dispose() {
    this.disposed = true;
    for (const slot of this.slots.values()) clearTimeout(slot.timer);
    this.slots.clear();
  }
}
