import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CoreDatabase, coreSchemaVersion, providerWebhooksSchemaVersion } from "../core/database";
import { connectorsMigration, providerWebhooksMigration } from "./connector-schema";
import { ConnectorStore } from "./ConnectorStore";

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
it("upgrades old webhook records as generic while preserving hashes, calls and stored settings", () => {
  const directory = mkdtempSync(join(tmpdir(), "moshi-webhook-migration-"));
  directories.push(directory);
  const path = join(directory, "core.sqlite");
  const before = new CoreDatabase(path);
  before.db.exec("DROP TABLE IF EXISTS bot_webhook_deliveries; DROP TABLE bot_webhook_calls; DROP TABLE bot_webhooks;");
  before.db.exec(connectorsMigration);
  before.db.prepare("INSERT INTO bot_webhooks (id, bot_id, name, secret_hash, secret_set_at, created_at) VALUES (?, 'b1', 'existing', ?, 123, 100)").run("wh_AAAAAAAAAAAAAAAA", "a".repeat(64));
  before.db.exec(`INSERT INTO bot_webhook_calls (id, hook_id, received_at, state, size, preview, headers_json) VALUES ('call_AAAAAAAAAAAAAAAAAAAA', 'wh_AAAAAAAAAAAAAAAA', 124, 'woke', 2, '{}', '{}');`);
  before.db.prepare("INSERT INTO connector_settings (key, value) VALUES ('global', ?)").run('{"pollMinutes":3}');
  before.db.exec(`PRAGMA user_version = ${providerWebhooksSchemaVersion - 1}`);
  before.close();
  const after = new CoreDatabase(path);
  try {
    const store = new ConnectorStore(after);
    expect(store.hook("wh_AAAAAAAAAAAAAAAA")).toMatchObject({ kind: "generic", secretRef: null, secretHash: "a".repeat(64), secretSetAt: 123, createdAt: 100 });
    expect(store.calls("wh_AAAAAAAAAAAAAAAA")).toHaveLength(1);
    expect(store.settings().pollMinutes).toBe(3);
    expect(after.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
  } finally { after.close(); }
});

it("replays the provider migration without changing provider secrets or delivery marks", () => {
  const core = new CoreDatabase(":memory:");
  try {
    core.db.prepare("INSERT INTO bot_webhooks (id, bot_id, name, kind, secret_ref, secret_hash, secret_set_at, created_at) VALUES (?, 'b1', 'provider', 'github', 'keychain://test/provider', NULL, 1, 1)").run("wh_AAAAAAAAAAAAAAAA");
    const store = new ConnectorStore(core);
    store.takeWebhookDelivery("wh_AAAAAAAAAAAAAAAA", "delivery-1");
    providerWebhooksMigration(core.db);
    expect(store.hook("wh_AAAAAAAAAAAAAAAA")).toMatchObject({ kind: "github", secretHash: null, secretRef: "keychain://test/provider" });
    expect(store.takeWebhookDelivery("wh_AAAAAAAAAAAAAAAA", "delivery-1")).toBe(false);
  } finally { core.close(); }
});
