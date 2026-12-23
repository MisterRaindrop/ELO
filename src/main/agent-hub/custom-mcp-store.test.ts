import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomMcpSaveRequest } from "../../shared/settings/agent-hub-channels";
import { KeychainService } from "../hosts/keychain-service";
import { CustomMcpStore } from "./custom-mcp-store";

const input: CustomMcpSaveRequest = {
  name: " example.com ", enabled: true, transport: "stdio", command: "example",
  clients: ["claude", "codex", "agy"], scope: "local",
};

describe("CustomMcpStore", () => {
  let root: string;
  let path: string;
  let store: CustomMcpStore;
  const values = new Map<string, string>();
  const refs = new KeychainService(undefined, "test.profile");
  const keychain = {
    referenceForCustomMcp: refs.referenceForCustomMcp.bind(refs),
    getSecret: vi.fn(async (ref: string) => values.get(ref) ?? null),
    setSecret: vi.fn(async (ref: string, value: string) => { values.set(ref, value); }),
    deleteSecret: vi.fn(async (ref: string) => values.delete(ref)),
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "elo-mcp-store-"));
    path = join(root, "agent-hub-custom-mcps.json");
    store = new CustomMcpStore(root, keychain);
    values.clear();
    vi.clearAllMocks();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    { name: " MoShI " }, { name: "../name" }, { name: "x".repeat(65) }, { name: "bad name" },
    { clients: [] }, { clients: ["bogus"] }, { transport: "web" }, { command: " " },
    { transport: "http", url: "file:///private" }, { transport: "http", url: "https://" },
    { scope: "wrong" }, { scope: "selected", hostIds: [] }, { headers: { a: "invalid\nheader" } },
  ])("rejects invalid metadata %o before touching Keychain", async patch => {
    await expect(store.save({ ...input, ...patch, secretEnvValues: { TOKEN: "secret" } } as CustomMcpSaveRequest)).rejects.toThrow();
    expect(keychain.setSecret).not.toHaveBeenCalled();
    expect(store.list()).toEqual([]);
  });

  it("scopes, updates, keeps and deletes credentials without serializing their values", async () => {
    const saved = await store.save({
      ...input, secretEnvValues: { TOKEN: "value-one", KEEP: "value-two" }, secretHeaderValues: { Authorization: "value-three" },
    });
    expect(saved.name).toBe("example.com");
    expect(saved.displayName).toBe("example.com");
    expect([...values.keys()].map(decodeURIComponent)).toContain(`keychain://test.profile/custom-mcp:${saved.id}:env:TOKEN`);
    expect(JSON.stringify(saved)).not.toContain("value-");
    expect(readFileSync(path, "utf8")).not.toContain("value-");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const updated = await store.save({ ...input, id: saved.id, secretEnvValues: { TOKEN: "", NEW: "value-four" } });
    expect(updated.secretEnvKeys).toEqual(["KEEP", "NEW"]);
    expect(updated.secretHeaderKeys).toEqual(["Authorization"]);
    expect(values.size).toBe(3);
    const reloaded = new CustomMcpStore(root, keychain);
    expect(reloaded.list()).toEqual([updated]);
    expect(readFileSync(path, "utf8")).not.toContain("value-");
    expect(await reloaded.resolveSecrets(saved.id)).toEqual({
      env: { KEEP: "value-two", NEW: "value-four" }, headers: { Authorization: "value-three" },
    });
    await reloaded.delete(saved.id);
    expect(values.size).toBe(0);
    expect(store.list()).toEqual([]);
  });

  it("rejects duplicate names and plaintext collisions with retained credentials", async () => {
    const saved = await store.save({ ...input, secretHeaderValues: { Authorization: "sensitive" } });
    await expect(store.save(input)).rejects.toThrow();
    await expect(store.save({ ...input, id: saved.id, headers: { authorization: "sensitive" } })).rejects.toThrow();
    expect(readFileSync(path, "utf8")).not.toContain("sensitive");
    expect(store.list()).toEqual([saved]);
  });

  it("restores a previous credential if a later write fails and never surfaces its value", async () => {
    const saved = await store.save({ ...input, secretEnvValues: { TOKEN: "old" } });
    keychain.setSecret.mockImplementationOnce(async (ref, value) => { values.set(ref, value); })
      .mockRejectedValueOnce(new Error("sensitive"));
    await expect(store.save({ ...input, id: saved.id, secretEnvValues: { TOKEN: "new", OTHER: "sensitive" } }))
      .rejects.toThrow(/钥匙串/u);
    expect([...values.values()]).toEqual(["old"]);
    expect(store.list()).toEqual([saved]);
  });

  it.each(["read_only", "approve_writes"] as const)("rejects unenforceable %s", async toolPolicy => {
    await expect(store.save({ ...input, toolPolicy })).rejects.toThrow(/cannot enforce/);
  });

  it("defaults to full and refuses Claude disabledTools", async () => {
    await expect(store.save({ ...input, disabledTools: ["write"] })).rejects.toThrow(/Claude Code/);
    expect((await store.save(input)).toolPolicy).toBe("full");
  });

  it.each([
    ...["TOKEN", "MY_SECRET", "password", "passwd", "API_KEY", "X-Api-Key", "Authorization", "Cookie", "bearer", "CREDENTIAL", "private_key", "Access-Key", "session_id"]
      .map(key => ({ headers: { [key]: "sensitive" } })),
    { env: { PRIVATE_KEY: "sensitive" } },
    ...["Bearer ", "sk-", "ghp_", "gho_", "github_pat_", "xoxb-", "xoxp-", "AIza"].flatMap(prefix => [
      { env: { VALUE: prefix + "sensitive" } }, { headers: { "X-Foo": prefix + "sensitive" } }, { args: [prefix + "sensitive"] },
    ]),
    ...["--token=", "--api-key=", "--password="].map(flag => ({ args: [flag + "sensitive"] })),
    { args: ["--token", "sensitive"] }, { url: "https://user:sensitive@example.org/" },
    ...["token", "api_key", "apikey", "key", "secret", "password", "auth", "access_token"].map(key => ({
      url: "https://example.org/?" + key + "=sensitive",
    })),
  ])("never writes credentials in ordinary fields %#", async patch => {
    const saved = await store.save(input);
    await expect(store.save({ ...input, id: saved.id, ...patch })).rejects.toThrow(/secretEnvValues.*secretHeaderValues/);
    expect(readFileSync(path, "utf8")).not.toContain("sensitive");
    expect(store.list()).toEqual([saved]);
  });

  it("binds retained credentials to normalized HTTP origin and clears obsolete keys on transport changes", async () => {
    const http = { ...input, transport: "http", url: "https://EXAMPLE.org:443/a" } as const;
    const { id } = await store.save({ ...http, secretHeaderValues: { Authorization: "old" } });
    await store.save({ ...http, id, url: "https://example.org/b" });
    const moved = { ...http, id, url: "http://example.org/b" };
    await expect(store.save(moved)).rejects.toThrow(/confirmReuseSecrets/);
    await store.save({ ...moved, confirmReuseSecrets: true });
    expect([...values.values()]).toEqual(["old"]);
    expect((await store.save({ ...input, id, secretEnvValues: { TOKEN: "new" } })).secretHeaderKeys).toEqual([]);
    expect([...values.values()]).toEqual(["new"]);
    expect((await store.save({ ...http, id })).secretEnvKeys).toEqual([]);
    expect(values.size).toBe(0);
  });

  it.each([{ command: "changed" }, { args: ["changed"] }])("requires consent for retained stdio keys %o", async patch => {
    const { id } = await store.save({ ...input, secretEnvValues: { TOKEN: "old", SECOND: "two" } });
    const moved = { ...input, id, ...patch, secretEnvValues: { TOKEN: "new" } };
    await expect(store.save(moved)).rejects.toThrow(/confirmReuseSecrets/);
    await store.save({ ...moved, confirmReuseSecrets: true });
    expect([...values.values()]).toEqual(["new", "two"]);
    await store.save({ ...input, id, secretEnvValues: { TOKEN: "replacement", SECOND: "" } });
    expect([...values.values()]).toEqual(["replacement"]);
  });

  it("fails closed on unknown catalog versions", async () => {
    writeFileSync(path, '{"schemaVersion":2}');
    await expect(store.save(input)).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe('{"schemaVersion":2}');
  });
});
