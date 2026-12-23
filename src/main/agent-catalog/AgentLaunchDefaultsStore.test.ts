import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STORED_ENV_VALUE } from "../../shared/agent-launch-defaults";
import { AgentLaunchDefaultsStore, createAgentLaunchEnvSecrets } from "./AgentLaunchDefaultsStore";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true }))); });
type Secrets = NonNullable<ConstructorParameters<typeof AgentLaunchDefaultsStore>[0]["secrets"]>;

async function fixture(value?: unknown, secrets?: Secrets) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "agent-launch-test-"));
  directories.push(directory);
  const store = new AgentLaunchDefaultsStore({ dataDirectory: directory, secrets });
  if (value !== undefined) await fs.writeFile(store.filePath, JSON.stringify(value));
  return store;
}

function credentialStore() {
  const values = new Map<string, string>();
  return {
    values,
    get: vi.fn(async (ref: string) => values.get(ref)),
    set: vi.fn(async (ref: string, value: string) => { values.set(ref, value); }),
    delete: vi.fn(async (ref: string) => { values.delete(ref); }),
  };
}

const openAiRef = "agent-launch-env:codex:OPENAI_API_KEY";
const claudeRef = "agent-launch-env:claude:ANTHROPIC_AUTH_TOKEN";

describe("Agent launch v2 storage", () => {
  it("migrates v1 on read, preserving catalog ids, custom models, arguments and environment on disk", async () => {
    const agents = { "qwen-code": { extraArgs: "--verbose", env: { NOTE: "two words", API_TOKEN: "private" } }, claude: { model: "custom/model-v9", effort: "high" } };
    const store = await fixture({ version: 1, agents });
    expect(await store.get()).toEqual({ agents });
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toEqual({ version: 2, agents });
    if (process.platform !== "win32") expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(path.dirname(store.filePath))).toEqual(["agent-launch-defaults.json"]);
  });
  it("persists default, availability and command overrides in v2", async () => {
    const store = await fixture({ version: 2, defaultAgent: "gemini", agents: { codex: { enabled: false }, gemini: { commandOverride: '\"/opt/my bin/gemini\" --debug' } } });
    expect(await store.get()).toEqual({ defaultAgent: "gemini", agents: { codex: { enabled: false }, gemini: { commandOverride: '\"/opt/my bin/gemini\" --debug' } } });
    await store.set(await store.get());
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toHaveProperty("version", 2);
  });
  it("does not silently overwrite an unsupported future version", async () => {
    const store = await fixture({ version: 99, agents: { claude: { model: "future" } } });
    await expect(store.get()).rejects.toThrow(/version/i);
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toHaveProperty("version", 99);
  });
});

describe("Agent launch credential storage", () => {
  it("stores DATABASE_URL and URLs under arbitrary names in Keychain and keeps them across masked edits", async () => {
    const entries = new Map<string, string>();
    const secrets = createAgentLaunchEnvSecrets({
      getSecret: async (ref) => entries.get(ref) ?? null,
      setSecret: async (ref, value) => { entries.set(ref, value); },
      deleteSecret: async (ref) => entries.delete(ref),
    }, "test.elo.credentials");
    const store = await fixture(undefined, secrets);
    const url = "postgres://u:p@h/db";
    const endpoint = "https://user:pass@example.test";
    const env = { DATABASE_URL: url, ENDPOINT: endpoint, NOTE: "https://example.test" };
    await store.setMasked({ agents: { codex: { env } } });
    const ref = (name: string) => `keychain://test.elo.credentials/agent-launch-env%3Acodex%3A${name}`;
    expect(entries).toEqual(new Map([[ref("DATABASE_URL"), JSON.stringify(url)], [ref("ENDPOINT"), JSON.stringify(endpoint)]]));
    const disk = await fs.readFile(store.filePath, "utf8");
    expect(JSON.parse(disk).agents.codex.env).toEqual({
      DATABASE_URL: "agent-launch-env:codex:DATABASE_URL",
      ENDPOINT: "agent-launch-env:codex:ENDPOINT",
      NOTE: env.NOTE,
    });
    const reopened = new AgentLaunchDefaultsStore({ dataDirectory: path.dirname(store.filePath), secrets });
    const masked = await reopened.getMasked();
    expect(masked.agents.codex?.env).toEqual({ DATABASE_URL: STORED_ENV_VALUE, ENDPOINT: STORED_ENV_VALUE, NOTE: STORED_ENV_VALUE });
    await reopened.setMasked({ ...masked, defaultAgent: "codex" });
    expect((await reopened.getResolved()).agents.codex?.env).toEqual(env);
    await reopened.set({ agents: { codex: { env: { ENDPOINT: env.NOTE } } } });
    expect(entries.size).toBe(0);
    expect((await reopened.getResolved()).agents.codex?.env).toEqual({ ENDPOINT: env.NOTE });
  });

  it.each([1, 2, 3])("migrates plaintext connection credentials from version %i", async (version) => {
    const secrets = credentialStore();
    const env = { DATABASE_URL: "postgres://u:p@h/db", CUSTOM: "redis://u:p@h", DB_PASS: "fixture-password", NOTE: "keep" };
    const store = await fixture({ version, agents: { codex: { env } } }, secrets);
    expect((await store.getResolved()).agents.codex?.env).toEqual(env);
    expect(secrets.values).toEqual(new Map([
      ["agent-launch-env:codex:DATABASE_URL", env.DATABASE_URL],
      ["agent-launch-env:codex:CUSTOM", env.CUSTOM],
      ["agent-launch-env:codex:DB_PASS", env.DB_PASS],
    ]));
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toEqual({
      version: 3,
      agents: { codex: { env: {
        DATABASE_URL: "agent-launch-env:codex:DATABASE_URL",
        CUSTOM: "agent-launch-env:codex:CUSTOM",
        DB_PASS: "agent-launch-env:codex:DB_PASS",
        NOTE: "keep",
      } } },
    });
  });

  it("preserves existing Keychain slots when migrating a mixed v3 file", async () => {
    const secrets = credentialStore();
    const endpointRef = "agent-launch-env:codex:ENDPOINT:next";
    secrets.values.set(openAiRef, "existing-key");
    secrets.values.set(endpointRef, "redis://:password@h");
    const url = "postgres://u:p@h/db";
    const store = await fixture({ version: 3, agents: { codex: { env: {
      OPENAI_API_KEY: openAiRef, ENDPOINT: endpointRef, DATABASE_URL: url,
    } } } }, secrets);
    expect((await store.getResolved()).agents.codex?.env).toEqual({
      OPENAI_API_KEY: "existing-key", ENDPOINT: "redis://:password@h", DATABASE_URL: url,
    });
    expect(secrets.set).toHaveBeenCalledExactlyOnceWith("agent-launch-env:codex:DATABASE_URL", url);
    expect(secrets.delete).not.toHaveBeenCalled();
    expect(await fs.readFile(store.filePath, "utf8")).not.toContain(url);
  });

  it("preserves a legacy file when Keychain is absent and rejects saving new connection credentials", async () => {
    const url = "postgres://u:p@h/db";
    const store = await fixture({ version: 1, agents: { codex: { env: { DATABASE_URL: url } } } });
    const legacy = await fs.readFile(store.filePath, "utf8");
    expect((await store.getMasked()).agents.codex?.env?.DATABASE_URL).toBe(STORED_ENV_VALUE);
    await expect(store.set({ agents: { codex: { env: { CUSTOM: url } } } })).rejects.toThrow(/credential storage/iu);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(legacy);
  });

  it("writes only scoped references for sensitive env slots and masks every value in the settings response", async () => {
    const secrets = credentialStore();
    const store = await fixture(undefined, secrets);
    const settings = { agents: {
      codex: { model: "custom/model", env: { OPENAI_API_KEY: "codex-credential", NOTE: "plain value" } },
      claude: { env: { OPENAI_API_KEY: "claude-credential", ANTHROPIC_AUTH_TOKEN: "" } },
    } };
    expect(await store.setMasked(settings)).toEqual({ agents: {
      codex: { model: "custom/model", env: { OPENAI_API_KEY: STORED_ENV_VALUE, NOTE: STORED_ENV_VALUE } },
      claude: { env: { OPENAI_API_KEY: STORED_ENV_VALUE, ANTHROPIC_AUTH_TOKEN: STORED_ENV_VALUE } },
    } });
    const disk = await fs.readFile(store.filePath, "utf8");
    expect(disk).not.toMatch(/codex-credential|claude-credential/);
    expect(JSON.parse(disk)).toEqual({ version: 3, agents: {
      codex: { model: "custom/model", env: { OPENAI_API_KEY: openAiRef, NOTE: "plain value" } },
      claude: { env: { OPENAI_API_KEY: "agent-launch-env:claude:OPENAI_API_KEY", ANTHROPIC_AUTH_TOKEN: claudeRef } },
    } });
    expect(secrets.get).not.toHaveBeenCalled();
    const reopened = new AgentLaunchDefaultsStore({ dataDirectory: path.dirname(store.filePath), secrets });
    expect(await reopened.getResolved()).toEqual(settings);
    expect(await reopened.get()).toEqual(settings);
  });

  it.each([1, 2])("migrates legacy version %i once, even on a masked read", async (version) => {
    const secrets = credentialStore();
    const settings = { defaultAgent: "claude", agents: { claude: { extraArgs: "--verbose", env: { ANTHROPIC_AUTH_TOKEN: "old-auth", NOTE: "keep" } } } };
    const store = await fixture({ version, ...settings }, secrets);
    expect(await store.getMasked()).toEqual({ defaultAgent: "claude", agents: { claude: { extraArgs: "--verbose", env: { ANTHROPIC_AUTH_TOKEN: STORED_ENV_VALUE, NOTE: STORED_ENV_VALUE } } } });
    expect(secrets.get).not.toHaveBeenCalled();
    const disk = await fs.readFile(store.filePath, "utf8");
    expect(disk).not.toContain("old-auth");
    expect(JSON.parse(disk)).toEqual({ version: 3, defaultAgent: "claude", agents: { claude: { extraArgs: "--verbose", env: { ANTHROPIC_AUTH_TOKEN: claudeRef, NOTE: "keep" } } } });
    expect(await store.getResolved()).toEqual(settings);
    expect(await store.getMasked()).toBeDefined();
    expect(secrets.set).toHaveBeenCalledExactlyOnceWith(claudeRef, "old-auth");
    if (process.platform !== "win32") expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(path.dirname(store.filePath))).toEqual(["agent-launch-defaults.json"]);
  });

  it("serializes saves and removes replaced and deleted credentials after committing", async () => {
    const secrets = credentialStore();
    const store = await fixture(undefined, secrets);
    const first = store.set({ agents: { codex: { env: { OPENAI_API_KEY: "first-private" } }, claude: { env: { ANTHROPIC_AUTH_TOKEN: "removed-private" } } } });
    const second = store.set({ agents: { codex: { env: { OPENAI_API_KEY: "second-private", NOTE: "keep" } } } });
    expect((await first).agents.codex?.env?.OPENAI_API_KEY).toBe("first-private");
    expect((await second).agents.codex?.env?.OPENAI_API_KEY).toBe("second-private");
    expect(secrets.values).toEqual(new Map([[`${openAiRef}:next`, "second-private"]]));
    expect(secrets.delete.mock.calls).toEqual([[openAiRef], [claudeRef]]);
    expect(await fs.readFile(store.filePath, "utf8")).not.toMatch(/first-private|second-private|removed-private/);

    await store.setMasked({ agents: {} });
    expect(secrets.values.size).toBe(0);
    expect(await store.getResolved()).toEqual({ agents: {} });
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toEqual({ version: 3, agents: {} });
  });

  it("keeps masked references through an outage and retries reads on later launches", async () => {
    const secrets = credentialStore();
    const store = await fixture(undefined, secrets);
    await store.setMasked({ agents: { codex: { env: { OPENAI_API_KEY: "real-key", NOTE: "plain" } }, claude: { env: { ANTHROPIC_AUTH_TOKEN: "missing-key" } } } });
    secrets.get.mockRejectedValueOnce(new Error("credential store unavailable"));
    secrets.values.delete(claudeRef);
    expect(await store.getResolved()).toEqual({ agents: { codex: { env: { NOTE: "plain" } } } });
    const masked = await store.getMasked();
    expect(masked.agents.claude?.env?.ANTHROPIC_AUTH_TOKEN).toBe(STORED_ENV_VALUE);
    await store.setMasked({ ...masked, defaultAgent: "codex" });
    expect(secrets.set).toHaveBeenCalledTimes(2);
    expect(secrets.delete).not.toHaveBeenCalled();
    expect((await store.getResolved()).agents.codex?.env?.OPENAI_API_KEY).toBe("real-key");
  });

  it("preserves the exact legacy file on migration failure and retries without persisting new plaintext", async () => {
    const secrets = credentialStore();
    const legacy = { version: 2, agents: { claude: { env: { ANTHROPIC_AUTH_TOKEN: "legacy-private" } } } };
    const store = await fixture(legacy, secrets);
    const original = await fs.readFile(store.filePath, "utf8");
    secrets.set.mockRejectedValueOnce(new Error("credential store unavailable"));
    expect((await store.getMasked()).agents.claude?.env?.ANTHROPIC_AUTH_TOKEN).toBe(STORED_ENV_VALUE);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(original);
    secrets.set.mockRejectedValueOnce(new Error("credential store unavailable"));
    expect((await store.getResolved()).agents.claude?.env?.ANTHROPIC_AUTH_TOKEN).toBe("legacy-private");
    secrets.set.mockRejectedValueOnce(new Error("new-private must never surface in an error"));
    await expect(store.setMasked({ agents: { claude: { env: { ANTHROPIC_AUTH_TOKEN: "new-private" } } } }))
      .rejects.toThrow(/^Unable to save Agent launch environment in credential storage$/u);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(original);
    expect(secrets.values.size).toBe(0);

    expect((await store.getResolved()).agents.claude?.env?.ANTHROPIC_AUTH_TOKEN).toBe("legacy-private");
    expect(await fs.readFile(store.filePath, "utf8")).not.toContain("legacy-private");
  });

  it("rolls back staged credentials on both a partial Keychain failure and a failed JSON commit", async () => {
    const secrets = credentialStore();
    const store = await fixture(undefined, secrets);
    const original = { agents: { codex: { env: { OPENAI_API_KEY: "committed-private" } } } };
    const replacement = { agents: {
      codex: { env: { OPENAI_API_KEY: "replacement-private" } },
      claude: { env: { ANTHROPIC_AUTH_TOKEN: "new-private" } },
    } };
    await store.set(original);
    const disk = await fs.readFile(store.filePath, "utf8");
    secrets.set.mockImplementationOnce(async (ref, value) => { secrets.values.set(ref, value); });
    secrets.set.mockRejectedValueOnce(new Error("unavailable"));
    await expect(store.set(replacement)).rejects.toThrow(/credential storage/u);
    expect(secrets.values).toEqual(new Map([[openAiRef, "committed-private"]]));

    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("cannot rename"));
    try {
      await expect(store.set(replacement)).rejects.toThrow("cannot rename");
    } finally {
      rename.mockRestore();
    }
    expect(await store.getResolved()).toEqual(original);
    expect(secrets.values).toEqual(new Map([[openAiRef, "committed-private"]]));
    expect(await fs.readFile(store.filePath, "utf8")).toBe(disk);
    expect(await fs.readdir(path.dirname(store.filePath))).toEqual(["agent-launch-defaults.json"]);
  });

  it("retries failed credential deletion without exposing or reactivating the retired slot", async () => {
    const secrets = credentialStore();
    const store = await fixture(undefined, secrets);
    await store.set({ agents: { codex: { env: { OPENAI_API_KEY: "retired-private" } } } });
    secrets.delete.mockRejectedValueOnce(new Error("unavailable"));
    expect(await store.setMasked({ agents: {} })).toEqual({ agents: {} });
    expect(secrets.values.has(openAiRef)).toBe(true);
    expect(await store.getResolved()).toEqual({ agents: {} });
    expect(secrets.values.has(openAiRef)).toBe(false);
  });

  it("keeps the v2 behavior without a backend and reads existing v3 files without exposing references", async () => {
    const store = await fixture();
    const plain = { agents: { codex: { env: { OPENAI_API_KEY: "legacy-value", NOTE: "keep" } } } };
    expect(await store.set(plain)).toEqual(plain);
    expect(JSON.parse(await fs.readFile(store.filePath, "utf8"))).toEqual({ version: 2, ...plain });
    expect(await store.setMasked(await store.getMasked())).toEqual({ agents: { codex: { env: { OPENAI_API_KEY: STORED_ENV_VALUE, NOTE: STORED_ENV_VALUE } } } });
    expect(await store.get()).toEqual(plain);

    const protectedStore = await fixture({ version: 3, agents: { codex: { env: { OPENAI_API_KEY: openAiRef, NOTE: "keep" } } } });
    expect(await protectedStore.getResolved()).toEqual({ agents: { codex: { env: { NOTE: "keep" } } } });
    expect((await protectedStore.getMasked()).agents.codex?.env?.OPENAI_API_KEY).toBe(STORED_ENV_VALUE);
    await expect(protectedStore.set({ agents: {} })).rejects.toThrow(/credential storage/iu);
    expect(JSON.parse(await fs.readFile(protectedStore.filePath, "utf8"))).toHaveProperty("version", 3);
  });

  it("rejects a reference copied from another Agent, key, or Keychain namespace", async () => {
    const secrets = credentialStore();
    const store = await fixture({ version: 3, agents: { claude: { env: {
      OPENAI_API_KEY: openAiRef,
      ANTHROPIC_AUTH_TOKEN: "agent-launch-env:claude:OTHER_TOKEN",
      GITHUB_TOKEN: "keychain://internal/other-secret",
      NOTE: "plain",
    } } } }, secrets);
    expect(await store.getResolved()).toEqual({ agents: { claude: { env: { NOTE: "plain" } } } });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it("uses profile-scoped Keychain references and round-trips empty and oversized legacy values", async () => {
    const entries = new Map<string, string>();
    const keychain = {
      getSecret: vi.fn(async (ref: string) => entries.get(ref) ?? null),
      setSecret: vi.fn(async (ref: string, value: string) => {
        if (value === "" || Buffer.byteLength(value, "utf8") > 1500) throw new Error("Keychain command limit");
        entries.set(ref, value);
      }),
      deleteSecret: vi.fn(async (ref: string) => entries.delete(ref)),
    };
    const secrets = createAgentLaunchEnvSecrets(keychain, "test.elo.credentials");
    const settings = { agents: { codex: { env: { OPENAI_API_KEY: "密".repeat(4000), NPM_TOKEN: "" } } } };
    const store = await fixture({ version: 2, ...settings }, secrets);
    expect(await store.getResolved()).toEqual(settings);
    const longKey = "keychain://test.elo.credentials/agent-launch-env%3Acodex%3AOPENAI_API_KEY";
    expect(entries.get(longKey)).toMatch(/^chunks:[0-9]+$/u);
    expect(entries.get("keychain://test.elo.credentials/agent-launch-env%3Acodex%3ANPM_TOKEN")).toBe('""');
    expect(await fs.readFile(store.filePath, "utf8")).not.toContain("密");

    const missingChunk = `${longKey}%3Achunk%3A0`;
    entries.delete(missingChunk);
    expect(await store.getResolved()).toEqual({ agents: { codex: { env: { NPM_TOKEN: "" } } } });
    await store.setMasked({ agents: {} });
    expect(entries.size).toBe(0);
  });
});
