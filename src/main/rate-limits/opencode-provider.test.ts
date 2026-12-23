import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOpenCodeRateLimitProvider, resolveOpenCodeGoApiKey } from "./opencode-provider";
import { querySqliteReadOnly } from "./sqlite-readonly";

vi.mock("node:fs/promises", { spy: true });
vi.mock("./sqlite-readonly", { spy: true });

let dataHome: string;
beforeEach(async () => {
  dataHome = await mkdtemp(join(tmpdir(), "elo-opencode-"));
});
afterEach(async () => {
  await rm(dataHome, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function writeCredentials(rows: Array<[value: string, active: number, created: number]>): Promise<void> {
  const directory = join(dataHome, "opencode");
  await mkdir(directory);
  const db = new DatabaseSync(join(directory, "opencode.db"));
  try {
    db.exec("CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)");
    const insert = db.prepare("INSERT INTO credential VALUES ('opencode-go', ?, ?, ?)");
    for (const row of rows) insert.run(...row);
  } finally {
    db.close();
  }
}

it("prefers the inline Go credential without touching the file or database", async () => {
  const result = await resolveOpenCodeGoApiKey({
    OPENCODE_API_KEY: "fallback",
    OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { type: "api", key: "fixture-inline-key" } }),
    OPENCODE_DB: "/fixture/opencode.db",
    XDG_DATA_HOME: "/fixture",
  });
  expect(result).toEqual({ status: "found", key: "fixture-inline-key", tier: "opencode-auth-content" });
  expect(readFile).not.toHaveBeenCalled();
  expect(readdir).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  expect(querySqliteReadOnly).not.toHaveBeenCalled();
});

it.each(["inactive only", "corrupt active"])("falls back to the environment for %s database rows", async (scenario) => {
  const rows: Array<[string, number, number]> = [
    [JSON.stringify({ type: "key", key: "disabled" }), 0, 10],
    [JSON.stringify({ type: "key", key: "unknown-state" }), 2, 15],
  ];
  if (scenario === "corrupt active") rows.push(["{broken", 1, 20]);
  await writeCredentials(rows);
  const result = await resolveOpenCodeGoApiKey({ XDG_DATA_HOME: dataHome, OPENCODE_API_KEY: "fallback" });
  expect(result).toEqual({ status: "found", key: "fallback", tier: "environment" });
});

it("uses only the managed profile's active database key despite conflicting shell credentials", async () => {
  await writeCredentials([
    [JSON.stringify({ type: "key", key: "older" }), 1, 10],
    [JSON.stringify({ type: "key", key: "managed" }), 1, 20],
    ["{broken", 1, 30],
  ]);
  const result = await resolveOpenCodeGoApiKey({
    OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { type: "api", key: "inline" } }),
    OPENCODE_API_KEY: "fallback",
    OPENCODE_DB: ":memory:",
  }, dataHome);
  expect(result).toEqual({ status: "found", key: "managed", tier: "opencode-credential-database" });
});

it("uses auth.json when the inline JSON only configures another integration", async () => {
  const directory = join(dataHome, "opencode");
  await mkdir(directory);
  await writeFile(join(directory, "auth.json"), JSON.stringify({ "opencode-go": { type: "api", key: "file-key" } }));
  const result = await resolveOpenCodeGoApiKey({
    XDG_DATA_HOME: dataHome,
    OPENCODE_AUTH_CONTENT: JSON.stringify({ anthropic: { type: "api", key: "other-key" } }),
    OPENCODE_API_KEY: "fallback",
  });
  expect(result).toEqual({ status: "found", key: "file-key", tier: "opencode-auth-file" });
  expect(querySqliteReadOnly).not.toHaveBeenCalled();
});

it("does not treat another integration as an OpenCode Go key or send an anonymous request", async () => {
  const fetchFn = vi.fn();
  const provider = createOpenCodeRateLimitProvider({
    env: () => ({
      XDG_DATA_HOME: dataHome,
      OPENCODE_AUTH_CONTENT: JSON.stringify({ opencode: { type: "api", key: "not-a-go-key" } }),
      OPENCODE_DB: ":memory:",
    }),
    fetchFn,
  });
  expect(await provider.fetch()).toMatchObject({ provider: "opencode", status: "unauthenticated", windows: [] });
  expect(fetchFn).not.toHaveBeenCalled();
});

it.each(["environment", "injected"] as const)("uses the explicit %s key with the documented Go endpoint", async (source) => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    usage: {
      rolling: { status: "ok", percent: 30 },
      weekly: { status: "rate-limited", percent: 100 },
      monthly: { status: "ok", percent: 50 },
    },
  }));
  const provider = createOpenCodeRateLimitProvider({
    fetchFn,
    env: () => source === "environment" ? {
      XDG_DATA_HOME: dataHome, OPENCODE_API_KEY: "  fixture-key  ", OPENCODE_AUTH_CONTENT: "{}", OPENCODE_DB: ":memory:",
    } : {},
    ...(source === "injected" ? {
      resolveApiKey: async () => ({ status: "found", key: "fixture-key", tier: "environment" }),
    } : {}),
  });

  expect(await provider.fetch()).toMatchObject({
    status: "ok", plan: "Go",
    windows: [{ id: "5h", usedPercent: 30 }, { id: "weekly", usedPercent: 100 }, { id: "monthly", usedPercent: 50 }],
  });
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith("https://opencode.ai/inference/go/v1/usage", expect.objectContaining({
    method: "GET",
    headers: { Authorization: "Bearer fixture-key", Accept: "application/json" },
  }));
});
