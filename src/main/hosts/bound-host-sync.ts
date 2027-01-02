import type { AppSnapshot, HostRecord, HostSnapshot } from "../../shared/contracts";
import { isValidUplinkHostId, type HostBinding } from "../../shared/uplink/contracts";
import { targetSignature } from "./host-binding";
import type { HostUplinkStore } from "./host-uplink-store";

export interface HostSyncTransport {
  store: Pick<HostUplinkStore, "read" | "getCachedUplinkHostId" | "registry">;
  snapshot(): AppSnapshot | undefined;
  available(): boolean;
  isLocalHost(host: HostRecord): boolean;
  /** Verify the bound identity, then recheck the guard right before writing to SSH stdin. */
  connect(host: HostRecord, binding: HostBinding, current: () => boolean): Promise<{
    run(argv: string[], stdin?: string, maxBytes?: number): Promise<string>;
  }>;
}

interface Slot {
  timer?: NodeJS.Timeout;
  firstChange?: number;
  running?: Promise<void>;
  again?: boolean;
}

/** Debounce independently per host. No operation queues behind another host's SSH timeout. */
export abstract class BoundHostSync {
  private readonly slots = new Map<string, Slot>();
  private disposed = false;

  constructor(protected readonly transport: HostSyncTransport) {}

  protected abstract sync(entry: HostSnapshot, binding: HostBinding, current: () => boolean): Promise<void>;
  protected failed(_id: string) {}

  schedule(onlyHostId?: string) {
    try {
      if (this.disposed || !this.transport.available()) return;
      for (const { host } of this.transport.snapshot()?.hosts ?? []) {
        if ((onlyHostId && host.id !== onlyHostId) || !this.transport.store.getCachedUplinkHostId(host.id)) continue;
        const slot = this.slot(host.id);
        clearTimeout(slot.timer);
        slot.firstChange ??= Date.now();
        slot.timer = setTimeout(() => {
          if (slot.running) slot.again = true;
          else void this.flush(host.id);
        }, Math.max(0, Math.min(500, slot.firstChange + 3000 - Date.now())));
        slot.timer.unref?.();
      }
    } catch { /* Snapshot unavailable during startup/shutdown. */ }
  }

  private slot(id: string): Slot {
    const slot = this.slots.get(id) ?? {};
    this.slots.set(id, slot);
    return slot;
  }

  protected flush(id: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const slot = this.slot(id);
    if (slot.running) return slot.running;
    clearTimeout(slot.timer);
    slot.timer = undefined;
    slot.firstChange = undefined;
    slot.again = false;
    slot.running = this.run(id).catch(() => this.failed(id)).finally(() => {
      slot.running = undefined;
      if (slot.again) void this.flush(id);
    });
    return slot.running;
  }

  private async run(id: string) {
    const { store, available, snapshot, isLocalHost } = this.transport;
    if (!available()) return;
    const { bindings, space, pendingOps } = await store.read();
    const binding = bindings.find((candidate) => candidate.localHostId === id);
    if (!binding || !isValidUplinkHostId(binding.uplinkHostId) || !space?.enabled || !space.clientId ||
        binding.spaceId !== space.spaceId || binding.relayUrl !== space.relayUrl ||
        pendingOps.some((op) => op.localHostId === id && op.bindingRevision === binding.bindingRevision)) return;
    const live = () => {
      if (this.disposed || !available() || store.registry.getRevision(id) !== binding.bindingRevision) return;
      const entry = snapshot()?.hosts.find(({ host }) => host.id === id);
      if (entry?.runtimeState === "online" && !isLocalHost(entry.host) &&
          targetSignature(entry.host) === targetSignature(binding.boundTarget)) return entry;
    };
    const entry = live();
    if (entry) await this.sync(entry, binding, () => Boolean(live()));
  }

  dispose() {
    this.disposed = true;
    for (const slot of this.slots.values()) clearTimeout(slot.timer);
    this.slots.clear();
  }
}
