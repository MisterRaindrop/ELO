import { randomUUID } from "node:crypto";
import type { HostRecord } from "../../shared/contracts";
import type { HostBinding, ResourceHandle, UplinkBoundTarget } from "../../shared/uplink/contracts";

export type HostTarget = Pick<HostRecord, "id" | "address" | "sshPort" | "username">;

export function targetSignature(target: UplinkBoundTarget): string {
  return JSON.stringify([target.address, target.sshPort, target.username]);
}

interface BindingIdentity {
  bindingId: string;
  bindingRevision: number;
  target?: string;
}

type InvalidationListener = (hostId: string, revision: number) => void;

/** One registry per Main/profile. Routes and connection generations are deliberately absent. */
export class HostBindingRegistry {
  private readonly hosts = new Map<string, BindingIdentity>();
  private readonly owners = new Map<string, string>();
  private readonly listeners = new Set<InvalidationListener>();

  getRevision(hostId: string): number {
    return this.hosts.get(hostId)?.bindingRevision ?? 0;
  }

  bumpRevision(hostId: string): number {
    const bindingRevision = this.getRevision(hostId) + 1;
    this.install(hostId, { bindingId: randomUUID(), bindingRevision });
    return bindingRevision;
  }

  /** Also covers callers that don't yet receive an explicit host-edited event. */
  observeTarget(host: HostTarget): void {
    const target = targetSignature(host);
    const current = this.hosts.get(host.id);
    if (current?.target === target) return;
    if (current?.target === undefined) {
      this.identity(host.id).target = target;
      return;
    }
    this.install(host.id, {
      bindingId: randomUUID(),
      bindingRevision: current.bindingRevision + 1,
      target,
    });
  }

  /** Restore a verified snapshot without rolling back edits observed while reading it. */
  registerBinding(binding: HostBinding): void {
    const { localHostId, bindingId, bindingRevision, boundTarget } = binding;
    const current = this.hosts.get(localHostId);
    if (current && current.bindingRevision >= bindingRevision) return;
    this.install(localHostId, { bindingId, bindingRevision, target: targetSignature(boundTarget) });
  }

  createHandle(hostId: string, resourceId: string, leaseId?: string): Readonly<ResourceHandle> {
    const { bindingId, bindingRevision } = this.identity(hostId);
    return Object.freeze({ bindingId, bindingRevision, resourceId, ...(leaseId === undefined ? {} : { leaseId }) });
  }

  isHandleCurrent(handle: ResourceHandle): boolean {
    const owner = this.owners.get(handle.bindingId);
    return owner !== undefined && this.getRevision(owner) === handle.bindingRevision;
  }

  onInvalidated(listener: InvalidationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private identity(hostId: string): BindingIdentity {
    const current = this.hosts.get(hostId);
    if (current) return current;
    const initial = { bindingId: randomUUID(), bindingRevision: 0 };
    this.install(hostId, initial);
    return initial;
  }

  private install(hostId: string, next: BindingIdentity): void {
    const owner = this.owners.get(next.bindingId);
    if (owner !== undefined && owner !== hostId) throw new Error("Duplicate host binding ID");
    const previous = this.hosts.get(hostId);
    if (previous) this.owners.delete(previous.bindingId);
    this.hosts.set(hostId, next);
    this.owners.set(next.bindingId, hostId);
    if (!previous && next.bindingRevision === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(hostId, next.bindingRevision);
      } catch (error) {
        // A failed cleanup must not prevent other resource owners from invalidating.
        console.error("Host binding invalidation failed", error);
      }
    }
  }
}

// Existing Main composition roots can share invalidations without changing their constructors.
export const mainHostBindings = new HostBindingRegistry();
