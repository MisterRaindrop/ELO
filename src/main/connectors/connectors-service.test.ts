import { afterEach, describe, expect, it, vi } from "vitest";
import { connectorChannels } from "../../shared/bot-connectors";
import { connectorWorld, fakeFetch, ok } from "./connectors.test-support";
import { ConnectorsService, type ConnectorsServiceOptions } from "./connectors-service";
import type { GitLabDiscoveryResult } from "./gitlab-cli";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn() }));
vi.mock("electron", () => ({ clipboard }));

const services: ConnectorsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.stop())); });

function setup(options: {
  glab?: ConnectorsServiceOptions["glab"];
  routes?: Parameters<typeof fakeFetch>[0];
} = {}) {
  const w = connectorWorld();
  const gh = {
    run: vi.fn(async () => ok("")),
    authStatus: vi.fn(async () => ({ ghAvailable: true, accounts: [{ host: "github.com", user: "octo", active: true, source: "keyring" as const, scopes: [] }, { host: "github.com", user: "ci", active: false, source: "env" as const, scopes: [] }], error: null })),
    orgs: vi.fn(async () => ["acme"]),
  };
  const { fetcher, calls } = fakeFetch({ "GET /user": () => ({ body: { username: "li" } }), ...options.routes });
  const notify = vi.fn();
  const service = new ConnectorsService({
    core: w.core,
    bots: w.bots,
    items: w.items,
    supervisor: () => w.supervisor,
    gh,
    ...(options.glab ? { glab: options.glab } : {}),
    keychain: w.keychain,
    notify,
    fetch: fetcher,
    now: () => w.clock.now,
    log: () => undefined,
  });
  services.push(service);
  return { ...w, gh, glab: options.glab, fetchCalls: calls, notify, service, handlers: service.handlers() };
}

describe("ConnectorsService", () => {
  it("defaults to five minutes only when no polling value was stored", () => {
    const w = setup();
    expect(w.service.overview().settings.pollMinutes).toBe(5);
    w.core.db.prepare("INSERT INTO connector_settings (key, value) VALUES ('global', ?)").run(JSON.stringify({ pollMinutes: 3 }));
    expect(w.service.overview().settings.pollMinutes).toBe(3);
    expect(JSON.parse((w.core.db.prepare("SELECT value FROM connector_settings WHERE key = 'global'").get() as { value: string }).value)).toEqual({ pollMinutes: 3 });
  });

  it("keeps new and rotated webhook secrets in main, copying only through the clipboard", async () => {
    const w = setup();
    const created = await w.handlers[connectorChannels.webhookCreate]!({ botId: "b1", name: "部署" }) as { hook: { id: string } };
    expect(created).not.toHaveProperty("secret");
    expect(await w.handlers[connectorChannels.webhookCopy]!({ hookId: created.hook.id, kind: "secret" })).toEqual({ copied: true });
    const secret = clipboard.writeText.mock.calls.at(-1)![0];
    expect(secret).toMatch(/^moshiwh_/u);
    const rotated = await w.handlers[connectorChannels.webhookRotate]!({ hookId: created.hook.id });
    expect(rotated).not.toHaveProperty("secret");
    await w.handlers[connectorChannels.webhookCopy]!({ hookId: created.hook.id, kind: "secret" });
    expect(clipboard.writeText.mock.calls.at(-1)![0]).not.toBe(secret);
    const saved = await w.handlers[connectorChannels.gitlabHostSave]!({ baseUrl: "https://gitlab.example.com", token: "test-gitlab-secretsecretsecret00" });
    const view = JSON.stringify([created, rotated, saved, w.handlers[connectorChannels.bot]!({ botId: "b1" }), w.handlers[connectorChannels.overview]!(undefined)]);
    expect(view).not.toMatch(/moshiwh_|test-gitlab-|secretHash|tokenRef|secret_hash/u);
    await w.handlers[connectorChannels.webhookRelease]!({ hookId: created.hook.id });
    await expect(w.handlers[connectorChannels.webhookCopy]!({ hookId: created.hook.id, kind: "secret" })).rejects.toThrow();
  });

  it("starts with the listener off, and turns it on only on 127.0.0.1 unless the LAN is chosen", async () => {
    const w = setup();
    await w.service.start();
    expect(w.service.overview().server).toMatchObject({ listening: false, settings: { enabled: false, lan: false } });
    const overview = await w.service.setSettings({ webhooks: { enabled: false, lan: true, port: 47999 }, pollMinutes: 99 });
    expect(overview.settings).toMatchObject({ webhooks: { enabled: false, lan: true, port: 47999 }, pollMinutes: 60, forgeEvents: true });
  });

  it("emits onChange when background readAccounts() completes after start()", async () => {
    let resolveGlab!: (value: GitLabDiscoveryResult) => void;
    const glab = {
      discover: vi.fn(() => new Promise<GitLabDiscoveryResult>((resolve) => { resolveGlab = resolve; })),
      tokenFor: vi.fn(async () => null),
    };
    const w = setup({ glab });
    const onChange = vi.fn();
    w.service.onChange(onChange);

    await w.service.start();
    // GitHub readAccounts resolves on microtask.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const afterGithub = onChange.mock.calls.length;
    expect(afterGithub).toBeGreaterThanOrEqual(1);

    // GitLab readAccounts resolves later and emits another onChange.
    resolveGlab({ glabAvailable: true, hosts: [], error: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onChange.mock.calls.length).toBe(afterGithub + 1);
  });

  it("emits onChange notifications on githubRefresh and gitlabRefresh IPC handlers", async () => {
    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [
          {
            host: "code.example.com",
            baseUrl: "https://code.example.com",
            user: null,
            source: "glab",
            credential: { token: "test-gitlab-refresh1234567890", kind: "private-token" },
          },
        ],
        error: null,
      })),
      tokenFor: vi.fn(async () => ({ token: "test-gitlab-refresh1234567890", kind: "private-token" as const })),
    };
    const w = setup({
      glab,
      routes: {
        "GET /user": () => ({ body: { username: "alice" } }),
      },
    });
    const onChange = vi.fn();
    w.service.onChange(onChange);

    await w.handlers[connectorChannels.githubRefresh]!(undefined);
    expect(onChange).toHaveBeenCalledTimes(1);

    await w.handlers[connectorChannels.gitlabRefresh]!(undefined);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("lets a Bot act as a keyring account gh has, never an environment token's", async () => {
    const w = setup();
    await w.service.github.refresh();
    expect(w.service.setBotSettings({ botId: "b1", github: { account: { host: "github.com", user: "octo" }, replies: true } }).github).toMatchObject({ account: { host: "github.com", user: "octo" }, replies: true });
    expect(() => w.service.setBotSettings({ botId: "b1", github: { account: { host: "github.com", user: "ci" } } })).toThrow(/不能按 Bot 选/u);
    expect(() => w.service.setBotSettings({ botId: "nobody" })).toThrow(/Bot 不存在/u);
  });

  it("delivers what a granted request held through the supervisor, with the reply going back when allowed", async () => {
    const w = setup();
    w.service.setBotSettings({ botId: "b1", github: { replies: true } });
    const request = w.service.access.ask("b1", {
      source: "github", host: "github.com", login: "dana", place: "acme/app#41", url: "https://github.com/acme/app/pull/41", excerpt: "x",
      wake: { conversationId: "work", itemUid: null, note: "held note", replyTo: { source: "github", ref: "https://github.com/acme/app/pull/41", place: "acme/app#41" } },
    })!;
    expect(w.service.grantFacts(request.id).rows.map((row) => row.kind)).toEqual(["computer", "approvals", "replies", "held"]);
    w.service.decide({ requestId: request.id, grant: true });
    expect(w.supervisor.wakeForItem).toHaveBeenCalledWith("work", "b1", "held note", "Moshi（GitHub 事件，你刚允许的人）", expect.any(Function));
    expect(w.service.overview().requests).toEqual([]);
    expect(() => w.service.decide({ requestId: request.id })).toThrow(/允许或拒绝/u);
  });

  it("answers whether another Bot may hand a Bot work", () => {
    const w = setup();
    w.handlers[connectorChannels.accessSet]!({ botId: "b2", bots: "off" });
    expect(w.service.mayHandOff("b2", "b1")).toBe(false);
    expect(w.service.mayHandOff("b1", "b2")).toBe(true);
  });

  it("auto-detects glab accounts on start, uses redirect:error fetch with glab token, and preserves both PAT and glab usernames in ownLogins", async () => {
    const mrUrl = "https://code.example.com/example-org/example-repo/-/merge_requests/12";
    const glabToken = "test-gitlab-glabtoken1234567890";
    const patToken = "test-gitlab-override1234567890";
    const mrPayload = {
      iid: 12,
      title: "Support glab",
      web_url: mrUrl,
      state: "opened",
      draft: false,
      head_pipeline: { id: 101, status: "success" },
      detailed_merge_status: "mergeable",
    };
    const notesPayload = [
      { id: 10, body: "自己随手留一条备注", author: { username: "alice", name: "Alice" }, system: false, created_at: "2026-11-24T07:50:00Z" },
    ];
    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [
          {
            host: "code.example.com",
            baseUrl: "https://code.example.com",
            user: null,
            source: "glab",
            credential: { token: glabToken, kind: "private-token" },
          },
        ],
        error: null,
      })),
      tokenFor: vi.fn(async () => ({ token: glabToken, kind: "private-token" as const })),
    };
    const w = setup({
      glab,
      routes: {
        "GET /user": (init) => {
          const sent = (init.headers as Record<string, string>)["PRIVATE-TOKEN"];
          if (sent === patToken) return { body: { username: "pat-robot" } };
          if (sent === glabToken) return { body: { username: "alice" } };
          return { status: 401, body: {} };
        },
        "GET /projects/example-org%2Fexample-repo/merge_requests/12": (init) => ({
          body: {
            ...mrPayload,
            title: (init.headers as Record<string, string>)["PRIVATE-TOKEN"] === patToken ? "From PAT" : "From glab",
          },
        }),
        "GET /projects/example-org%2Fexample-repo/merge_requests/12/approvals": () => ({ body: { approved: false, approvals_left: 0, approved_by: [] } }),
        "GET /projects/example-org%2Fexample-repo/merge_requests/12/notes?sort=desc&order_by=created_at&per_page=50": () => ({ body: notesPayload }),
        "POST /projects/example-org%2Fexample-repo/merge_requests/12/notes": (init) => ({
          status: 201,
          body: { id: (init.headers as Record<string, string>)["PRIVATE-TOKEN"] === patToken ? 88 : 55 },
        }),
      },
    });

    const onChange = vi.fn();
    w.service.onChange(onChange);
    await w.service.start();
    // Flush background readAccounts kicked off by start().
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(glab.discover).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalled();

    const overview = w.service.overview();
    expect(overview.gitlabCli).toEqual({
      glabAvailable: true,
      accounts: [{ host: "code.example.com", baseUrl: "https://code.example.com", user: "alice", active: true, source: "glab" }],
      error: null,
      checkedAt: w.clock.now,
    });
    expect(overview.gitlab).toEqual([
      {
        baseUrl: "https://code.example.com",
        host: "code.example.com",
        username: "alice",
        tokenSaved: false,
        source: "glab",
        addedAt: w.clock.now,
        lastError: null,
      },
    ]);
    expect(w.service.botView("b1").gitlabCli).toEqual(overview.gitlabCli);

    // Refresh via IPC handler works, updates cliView, and notifies subscribers.
    const callsBeforeRefresh = onChange.mock.calls.length;
    const refreshed = await w.handlers[connectorChannels.gitlabRefresh]!(undefined);
    expect(glab.discover).toHaveBeenCalledTimes(2);
    expect(refreshed).toEqual(overview.gitlabCli);
    expect(onChange.mock.calls.length).toBe(callsBeforeRefresh + 1);

    // Reads MR and posts a reply through fetch(..., { redirect: "error" }) using glab token.
    const readViaGlab = await w.service.gitlab.mergeRequest(mrUrl);
    expect(readViaGlab).toMatchObject({ ok: true, pr: { number: 12, title: "From glab", state: "open" } });
    expect(await w.service.gitlab.note(mrUrl, "glab reply")).toBe("note-55");
    expect(w.fetchCalls.length).toBeGreaterThanOrEqual(5);
    for (const call of w.fetchCalls) {
      expect(call.init.redirect).toBe("error");
      expect((call.init.headers as Record<string, string>)["PRIVATE-TOKEN"]).toBe(glabToken);
    }

    // Saving a Keychain PAT (`pat-robot`) for the same host overrides glab for API calls,
    // while ownLogins("gitlab", "code.example.com") still includes BOTH `pat-robot` and `alice`!
    glab.tokenFor.mockClear();
    await w.handlers[connectorChannels.gitlabHostSave]!({ baseUrl: "https://code.example.com", token: patToken });
    expect(w.service.overview().gitlab).toEqual([
      {
        baseUrl: "https://code.example.com",
        host: "code.example.com",
        username: "pat-robot",
        tokenSaved: true,
        source: "token",
        addedAt: w.clock.now,
        lastError: null,
      },
    ]);
    const readViaPat = await w.service.gitlab.mergeRequest(mrUrl);
    expect(readViaPat).toMatchObject({ ok: true, pr: { number: 12, title: "From PAT" } });
    expect(await w.service.gitlab.note(mrUrl, "pat reply")).toBe("note-88");
    expect(glab.tokenFor).not.toHaveBeenCalled();

    // Verify during polling (under strict `listed` policy!) that alice's comment without @小助手
    // is treated as owner (does NOT create an external access request and does NOT wake the Bot),
    // and alice's comment with @小助手 wakes the Bot as owner (`来自用户自己的账号`).
    const { uid } = w.items.add({
      ownerBotId: "b1",
      conversationId: "work",
      title: "GLab MR",
      status: "working",
      links: [{ kind: "mr", ref: mrUrl }],
    }, { kind: "bot", botId: "b1", conversationId: "work" });
    w.service.access.setPolicy("b1", { gitlab: "listed" });
    await w.service.poller.tick();

    notesPayload.unshift({
      id: 11,
      body: "自己再补一句，没有提及 Bot",
      author: { username: "alice", name: "Alice" },
      system: false,
      created_at: "2026-11-24T08:05:00Z",
    });
    await w.service.poller.tick();
    expect(w.supervisor.wakeForItem).not.toHaveBeenCalled();
    expect(w.service.overview().requests).toEqual([]);
    const moshiNotes = w.items.show(uid).events.filter((event) => event.actor.kind === "moshi").map((event) => String(event.data.text));
    expect(moshiNotes.some((line) => line.includes("自己的留言或评审没有 @提及这个 Bot"))).toBe(true);

    notesPayload.unshift({
      id: 12,
      body: "@小助手 帮忙看看这个 MR",
      author: { username: "alice", name: "Alice" },
      system: false,
      created_at: "2026-11-24T08:06:00Z",
    });
    await w.service.poller.tick();
    expect(w.supervisor.wakeForItem).toHaveBeenCalledTimes(1);
    expect(w.supervisor.wakeForItem.mock.calls[0]![2]).toContain("来自用户自己的账号");
    expect(w.service.overview().requests).toEqual([]);
  });
});
