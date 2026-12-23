import { describe, expect, it, vi } from "vitest";
import { HostBindingRegistry } from "./host-binding";

const host = { id: "box", username: "dev", address: "a.example", sshPort: 22 };

describe("HostBindingRegistry", () => {
  it("issues frozen, serializable handles and invalidates only the edited host", () => {
    const registry = new HostBindingRegistry();
    const first = registry.createHandle(host.id, "forward", "direct-lease");
    const second = registry.createHandle(host.id, "editor");
    const other = registry.createHandle("other", "forward", "direct-lease");
    expect(Object.isFrozen(first)).toBe(true);
    expect(first).toMatchObject({ resourceId: "forward", leaseId: "direct-lease", bindingId: second.bindingId });
    expect(other.bindingId).not.toBe(first.bindingId);
    expect(registry.isHandleCurrent(structuredClone(first))).toBe(true);
    expect(registry.isHandleCurrent({ ...first, bindingId: "unknown" })).toBe(false);
    const notified = vi.fn();
    const unsubscribe = registry.onInvalidated(notified);
    expect(registry.bumpRevision(host.id)).toBe(first.bindingRevision + 1);
    expect(notified).toHaveBeenCalledExactlyOnceWith(host.id, first.bindingRevision + 1);
    expect(registry.isHandleCurrent(first)).toBe(false);
    expect(registry.isHandleCurrent(second)).toBe(false);
    expect(registry.isHandleCurrent(other)).toBe(true);
    unsubscribe();
    expect(registry.bumpRevision(host.id)).toBe(first.bindingRevision + 2);
    expect(notified).toHaveBeenCalledOnce();
  });

  it.each([{ address: "b.example" }, { username: "root" }, { sshPort: 2222 }])(
    "detects a target change %j once across independent consumers, including A to B to A",
    (change) => {
      const registry = new HostBindingRegistry();
      registry.observeTarget(host);
      const a = registry.createHandle(host.id, "cli");
      const b = { ...host, ...change };
      registry.observeTarget(b);
      registry.observeTarget(b);
      expect(registry.getRevision(host.id)).toBe(a.bindingRevision + 1);
      registry.observeTarget(host);
      expect(registry.getRevision(host.id)).toBe(a.bindingRevision + 2);
      expect(registry.isHandleCurrent(a)).toBe(false);
    },
  );

  it("keeps direct and uplink leases current across route and display changes", () => {
    const registry = new HostBindingRegistry();
    const direct = { ...host, displayName: "A", activeRoute: "direct" };
    const uplink = { ...host, displayName: "renamed", activeRoute: "uplink" };
    registry.observeTarget(direct);
    const a = registry.createHandle(host.id, "a", "direct");
    registry.observeTarget(uplink);
    const b = registry.createHandle(host.id, "b", "uplink");
    expect(b.bindingRevision).toBe(a.bindingRevision);
    expect(b.bindingId).toBe(a.bindingId);
    expect(registry.isHandleCurrent(a)).toBe(true);
    registry.bumpRevision(host.id);
    registry.observeTarget({ ...host, address: "b.example" });
    expect(registry.getRevision(host.id)).toBe(a.bindingRevision + 1);
  });
});
