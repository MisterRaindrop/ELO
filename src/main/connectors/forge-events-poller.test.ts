import { afterEach, describe, expect, it, vi } from "vitest";
import { BotAccess } from "./bot-access";
import { ConnectorStore } from "./ConnectorStore";
import { connectorWorld } from "./connectors.test-support";
import { ForgeEventPoller } from "./forge-events-poller";
import type { ForgeSnapshot, ForgeWatchState } from "./forge-snapshot";

const worlds: ReturnType<typeof connectorWorld>[] = [];
afterEach(() => { worlds.splice(0).forEach((w) => w.core.close()); });

function setup(shared: boolean) {
  const w = connectorWorld(); worlds.push(w);
  const store = new ConnectorStore(w.core, () => w.clock.now);
  const access = new BotAccess({ store, bots: w.bots, deliver: vi.fn() });
  access.setPolicy("b1", { github: "anyone" });
  const snapshots = new Map<string, ForgeSnapshot>();
  const refs: string[] = [];
  for (let n = 1; n <= 12; n++) {
    const ref = `https://github.com/acme/app/pull/${shared ? 1 : n}`;
    refs.push(ref);
    snapshots.set(ref, { source: "github", ref, place: `acme/app#${shared ? 1 : n}`, host: "github.com", title: "Fix", state: "open", comments: [], failures: [] });
    w.items.add({ ownerBotId: "b1", conversationId: "work", title: `Item ${n}`, status: "working", links: [{ kind: "pr", ref }] }, { kind: "bot", botId: "b1", conversationId: "work" });
  }
  const wake = vi.fn();
  const options = { store, items: w.items, bots: w.bots, access,
    github: { snapshot: vi.fn(async (ref: string) => snapshots.get(ref)!) }, ownLogins: () => [],
    settings: () => store.settings(), botSettings: (id: string) => store.botSettings(id),
    policyRule: (id: string, source: "github" | "gitlab") => store.policy(id)[source], wake };
  return { ...w, store, snapshots, refs, wake, options, poller: new ForgeEventPoller(options) };
}

describe("ForgeEventPoller wake budget regression", () => {
  it("upgrades shared and per-item legacy failure keys once and still wakes for a subsequent rerun", async () => {
    const w = setup(false);
    const ref = w.refs[0]!;
    const item = w.items.openItems().find((item) => item.links.some((link) => link.kind === "pr" && link.url === ref))!;
    const itemRef = `${ref}::item:${item.uid}`;
    const old: ForgeWatchState = { state: "open", seen: [], failures: ["head:build", "head:build:linux"] };
    for (const key of [ref, itemRef]) w.store.saveWatch(key, "github", old, false);
    const snapshot = w.snapshots.get(ref)!;
    snapshot.failures = [{ name: "build", key: "head:build:10" }, { name: "build:linux", key: "head:build:linux:https://ci.example/run/10" }];
    await w.poller.tick();
    expect(w.wake).not.toHaveBeenCalled();
    for (const key of [ref, itemRef]) expect(w.store.watch<ForgeWatchState>(key)?.state.failures).toEqual(snapshot.failures.map((check) => check.key));
    snapshot.failures = [{ name: "build:linux", key: "head:build:linux:https://ci.example/run/11" }];
    const restarted = new ForgeEventPoller(w.options);
    await restarted.tick();
    await restarted.tick();
    expect(w.wake).toHaveBeenCalledOnce();
  });

  it("keeps the first genuine rerun visible when an upgraded watch already contains a run identity", async () => {
    const w = setup(false);
    const ref = w.refs[0];
    w.store.saveWatch(ref, "github", { state: "open", seen: [], failures: ["head:unit", "head:unit:run-1"] }, false);
    w.snapshots.get(ref)!.failures = [{ name: "unit", key: "head:unit:run-2" }];
    await w.poller.tick();
    expect(w.wake).toHaveBeenCalledOnce();
    expect(w.store.watch<ForgeWatchState>(ref)?.state.failures).toEqual(["head:unit:run-1", "head:unit:run-2"]);
  });

  it("does not advance watches beyond the ten-wake budget, then delivers the remainder", async () => {
    const w = setup(false);
    await w.poller.tick();
    for (const snapshot of w.snapshots.values()) snapshot.failures.push({ key: "head:test:run-1", name: "test" });
    await w.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(10);
    expect(w.store.watch<ForgeWatchState>(w.refs[11]!)?.state.failures).toEqual([]);
    await new ForgeEventPoller(w.options).tick();
    expect(w.wake).toHaveBeenCalledTimes(12);
    await w.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(12);
  });

  it("makes progress for more than ten items on one PR and remembers individual deliveries across poller restart", async () => {
    const w = setup(true);
    await w.poller.tick();
    const snapshot = w.snapshots.get(w.refs[0]!)!;
    snapshot.comments.push({ id: "c1", kind: "comment", author: { login: "dana" }, body: "Please review", url: snapshot.ref, at: 1 });
    snapshot.state = "merged";
    await w.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(10);
    expect(w.store.watch(w.refs[0]!)?.finished).toBe(false);
    const restarted = new ForgeEventPoller(w.options);
    await restarted.tick();
    expect(w.wake).toHaveBeenCalledTimes(12);
    expect(w.store.watch(w.refs[0]!)?.finished).toBe(true);
    await restarted.tick();
    expect(w.wake).toHaveBeenCalledTimes(12);
    expect(w.items.openItems()).toHaveLength(12);
  });
});
