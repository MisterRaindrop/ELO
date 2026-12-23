import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionSearchSettings } from "./session-search-settings";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-search-settings-"));
  roots.push(root);
  return root;
}

describe("session search settings", () => {
  it("is off everywhere until turned on, and keeps what was turned on across restarts", async () => {
    const dataDirectory = await directory();
    const settings = new SessionSearchSettings({ dataDirectory });
    await settings.load();
    expect(settings.isEnabled("local")).toBe(false);
    await settings.set(new Map([["local", true], ["host:a", true]]));
    await settings.set(new Map([["host:a", false], ["host:b", true]]));
    expect(JSON.parse(await readFile(join(dataDirectory, "session-search.json"), "utf8"))).toEqual({ version: 1, enabled: ["local", "host:b"] });
    const again = new SessionSearchSettings({ dataDirectory });
    await again.load();
    expect(["local", "host:a", "host:b"].map((key) => again.isEnabled(key))).toEqual([true, false, true]);
    // No temporary file is left behind.
    expect(await readdir(dataDirectory)).toEqual(["session-search.json"]);
  });

  it("forgets hosts that are gone when told which are known, and applies changes one after another", async () => {
    const dataDirectory = await directory();
    const settings = new SessionSearchSettings({ dataDirectory });
    await Promise.all([settings.set(new Map([["host:a", true]])), settings.set(new Map([["host:b", true]])), settings.set(new Map([["local", true]]))]);
    expect(["local", "host:a", "host:b"].every((key) => settings.isEnabled(key))).toBe(true);
    await settings.set(new Map([["local", true]]), new Set(["local", "host:b"]));
    expect(settings.isEnabled("host:a")).toBe(false);
    expect(settings.isEnabled("host:b")).toBe(true);
  });

  it("turns everything off for a damaged file and keeps it aside", async () => {
    const dataDirectory = await directory();
    await writeFile(join(dataDirectory, "session-search.json"), "{ not json");
    const settings = new SessionSearchSettings({ dataDirectory });
    await settings.load();
    expect(settings.isEnabled("local")).toBe(false);
    expect((await readdir(dataDirectory)).sort()).toEqual(["session-search.json.damaged"]);
  });
});
