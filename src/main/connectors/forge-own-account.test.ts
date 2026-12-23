// All identities and forge reads are local fakes; no gh, Keychain or network calls.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ForgeSource, GitHubAccountView } from "../../shared/bot-connectors";
import { ConnectorsService } from "./connectors-service";
import { connectorWorld } from "./connectors.test-support";
import type { ForgeComment, ForgeSnapshot } from "./forge-snapshot";

const accounts: GitHubAccountView[] = [
  { host: "github.com", user: "octo", active: true, source: "keyring", scopes: [] },
  { host: "github.com", user: "octo-work", active: false, source: "keyring", scopes: [] },
  { host: "code.example.com", user: "enterprise-only", active: true, source: "keyring", scopes: [] },
];
const targets: Array<{ source: ForgeSource; host: string; own: string; other: string }> = [
  { source: "github", host: "github.com", own: "octo", other: "enterprise-only" },
  { source: "github", host: "github.com", own: "OCTO-WORK", other: "gitlab-only" },
  { source: "github", host: "code.example.com", own: "enterprise-only", other: "octo" },
  { source: "github", host: "code.example.com", own: "enterprise-only", other: "gitlab-only" },
  { source: "gitlab", host: "code.example.com", own: "GITLAB-ONLY", other: "enterprise-only" },
  { source: "gitlab", host: "other.example.com", own: "octo", other: "gitlab-only" },
];

const dispose: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(dispose.splice(0).map((close) => close())); });

async function world(target = targets[0]!) {
  const w = connectorWorld();
  const service = new ConnectorsService({
    core: w.core, bots: w.bots, items: w.items, supervisor: () => w.supervisor, keychain: w.keychain,
    gh: {
      run: vi.fn(async () => { throw new Error("Unexpected gh call"); }),
      authStatus: vi.fn(async () => ({ ghAvailable: true, accounts, error: null })),
      orgs: vi.fn(async () => []),
    },
    fetch: vi.fn(async () => { throw new Error("Unexpected fetch"); }),
    now: () => w.clock.now,
  });
  dispose.push(async () => { await service.stop(); w.core.close(); });
  await service.github.readAccounts();
  service.store.saveGitlabHost({ baseUrl: "https://code.example.com", username: "gitlab-only", tokenRef: "fake:gitlab-one" });
  service.store.saveGitlabHost({ baseUrl: "https://other.example.com", username: "octo", tokenRef: "fake:gitlab-two" });
  service.access.setPolicy("b1", { github: "anyone", gitlab: "anyone" });
  service.setBotSettings({ botId: "b1", github: { replies: true } });
  const ref = `https://${target.host}/acme/app/${target.source === "github" ? "pull/41" : "-/merge_requests/41"}`;
  const { uid } = w.items.add({
    ownerBotId: "b1", conversationId: "work", title: "Fix login", status: "working",
    links: [{ kind: target.source === "github" ? "pr" : "mr", ref }],
  }, { kind: "bot", botId: "b1", conversationId: "work" });
  const snapshot: ForgeSnapshot = {
    source: target.source, host: target.host, ref, place: "acme/app#41", title: "Fix login", state: "open", comments: [], failures: [],
  };
  vi.spyOn(service.githubForge, "snapshot").mockImplementation(async () => snapshot);
  vi.spyOn(service.gitlab, "snapshot").mockImplementation(async () => snapshot);
  await service.poller.tick();
  let id = 0;
  const add = (login: string, body: string, extra: Partial<ForgeComment> = {}): void => {
    snapshot.comments.push({ id: `comment-${++id}`, kind: "comment", author: { login }, body, url: ref, at: w.clock.now, ...extra });
  };
  const activity = () => w.items.show(uid).events.filter((event) => event.actor.kind === "moshi").map((event) => String(event.data.text));
  return { ...w, service, snapshot, add, activity, wake: w.supervisor.wakeForItem };
}

describe("PR/MR wakes from connected accounts", () => {
  it.each(targets)("ignores $source $own on $host, while $other still wakes the Bot", async (target) => {
    const w = await world(target);
    w.add(target.own, "My progress update");
    await w.service.poller.tick();
    expect(w.wake).not.toHaveBeenCalled();
    expect(w.activity()).toHaveLength(1);
    expect(w.activity()[0]).toContain("没有转给 Bot");
    expect(w.service.access.requests()).toEqual([]);

    w.add(target.own, "@小助手 please check");
    await w.service.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(1);
    expect(w.wake.mock.calls[0]![2]).toContain("@小助手 please check");
    expect(w.wake.mock.calls[0]![2]).toContain("来自用户自己的账号");
    expect(w.wake.mock.calls[0]![2]).not.toContain("My progress update");

    w.add(target.other, "Another person's comment");
    await w.service.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(2);
    expect(w.wake.mock.calls[1]![2]).toContain("Another person's comment");
    await w.service.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(2);
  });

  it.each([
    { kind: "review_comment", body: "Inline feedback" },
    { kind: "review", body: "Looks good", reviewState: "APPROVED" },
    { kind: "review", body: "", reviewState: "APPROVED" },
    { kind: "review", body: "", reviewState: "CHANGES_REQUESTED" },
  ] satisfies Array<Partial<ForgeComment> & { body: string }>)("ignores an own $kind ($reviewState) without an address, including an empty approval", async (event) => {
    const w = await world();
    w.add("octo", event.body, event);
    await w.service.poller.tick();
    expect(w.wake).not.toHaveBeenCalled();
    expect(w.activity()).toHaveLength(1);
    expect(w.service.access.requests()).toEqual([]);
    w.add("octo", "@小助手 review this", { ...event, body: "@小助手 review this" });
    await w.service.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(1);
    expect(w.wake.mock.calls[0]![2]).toContain("@小助手 review this");
  });

  it("uses the chat @Name rule for the item's Bot, leaving unnamed own comments out of a mixed wake", async () => {
    const w = await world();
    w.add("octo", "小助手 please check");
    w.add("octo", "@审稿员 please check");
    w.add("octo", "Own status update");
    w.add("dana", "Please check my change");
    await w.service.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(1);
    const note = w.wake.mock.calls[0]![2];
    expect(note).toContain("Please check my change");
    expect(note).not.toContain("小助手 please check");
    expect(note).not.toContain("@审稿员");
    expect(note).not.toContain("Own status update");
    expect(w.activity()).toHaveLength(4);
  });

  it("keeps repository failures waking the Bot even alongside an ignored own comment", async () => {
    const w = await world();
    w.add("octo", "Own update");
    w.snapshot.failures = [{ key: "head:build", name: "build" }];
    await w.service.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(1);
    expect(w.wake.mock.calls[0]![2]).toContain("检查失败");
    expect(w.wake.mock.calls[0]![2]).not.toContain("Own update");
    expect(w.wake.mock.calls[0]![4]).toBeUndefined();
  });
});
