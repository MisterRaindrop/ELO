import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, coreSchemaVersion, resumeWorkDefaultSchemaVersion } from "./database";
import { ExecutionStore } from "../executions/ExecutionStore";

const opened: CoreDatabase[] = [];
const directories: string[] = [];
function path(): string {
  const directory = mkdtempSync(join(tmpdir(), "moshi-resume-profile-"));
  directories.push(directory);
  return join(directory, "moshi-core.sqlite");
}
function open(file: string): CoreDatabase {
  const core = new CoreDatabase(file);
  opened.push(core);
  return core;
}
const resume = (core: CoreDatabase) => new ExecutionStore(core).settings().resumeWorkOnRestart;
afterEach(() => {
  opened.splice(0).forEach((core) => core.close());
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

describe("resume work profile defaults", () => {
  it("seeds ON for a fresh profile and keeps it across reopening and an older client's save", () => {
    const file = path();
    const core = open(file);
    expect(resume(core)).toBe(true);
    new ExecutionStore(core).saveSettings({ maxDurationHours: 8, maxRounds: 30, preventSleep: true });
    core.close();
    expect(resume(open(file))).toBe(true);
  });

  it("keeps OFF for existing profiles with no stored choice, including the upgrade migration", () => {
    const file = path();
    const before = open(file);
    before.db.exec("DELETE FROM settings WHERE key = 'resumeWorkOnRestart'");
    before.db.exec(`PRAGMA user_version = ${resumeWorkDefaultSchemaVersion - 1}`);
    before.close();
    const after = open(file);
    expect(resume(after)).toBe(false);
    expect(after.db.prepare("SELECT value FROM settings WHERE key = 'resumeWorkOnRestart'").get()).toEqual({ value: "false" });
    after.close();
    expect(resume(open(file))).toBe(false);
  });

  it("uses the old OFF fallback even for an already upgraded database missing the setting", () => {
    const core = open(path());
    core.db.exec("DELETE FROM settings WHERE key = 'resumeWorkOnRestart'");
    core.db.prepare("INSERT INTO settings (key, value) VALUES ('maxRounds', '20')").run();
    expect(resume(core)).toBe(false);
  });

  it.each([true, false])("never changes the stored choice %s during an upgrade", (choice) => {
    const file = path();
    const before = open(file);
    before.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('resumeWorkOnRestart', ?)").run(JSON.stringify(choice));
    before.db.exec(`PRAGMA user_version = ${resumeWorkDefaultSchemaVersion - 1}`);
    before.close();
    expect(resume(open(file))).toBe(choice);
  });

  it.each(["hosts.json", "tasks.json", "workbenches.json"])("recognizes a pre-Core profile through %s", (store) => {
    const file = path();
    writeFileSync(join(file, "..", store), "{}");
    expect(resume(open(file))).toBe(false);
  });
});
