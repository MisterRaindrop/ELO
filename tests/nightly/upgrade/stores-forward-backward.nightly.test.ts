import fc from "fast-check";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AutopilotDatabase,
  autopilotSchemaVersion,
} from "../../../src/main/autopilot/AutopilotDatabase";
import { AutopilotStore } from "../../../src/main/autopilot/AutopilotStore";
import { TaskStore } from "../../../src/main/tasks/TaskStore";
import { defaultAutopilotSettings } from "../../../src/shared/autopilot-contracts";
import {
  defaultCodeEditorSettings,
  normalizeCodeEditorSettings,
} from "../../../src/shared/code-editor-settings";

const createdAt = "2026-10-01T12:00:00.000Z";
const updatedAt = "2026-12-02T08:00:00.000Z";
const legacyTask = {
  id: "task-1",
  title: "Verify the release archive",
  stage: "todo",
  priority: "high",
  checklist: [{ id: "item-1", title: "Read the release notes", done: true }],
  createdAt,
  updatedAt: createdAt,
};

let directory: string;
const databases: AutopilotDatabase[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "moshi-stores-upgrade-"));
});

afterEach(() => {
  databases.splice(0).forEach((database) => database.close());
  rmSync(directory, { recursive: true, force: true });
});

function openTaskStore(): TaskStore {
  return new TaskStore({ dataDirectory: directory, now: () => new Date(updatedAt) });
}

describe("TaskStore file compatibility", () => {
  it("reads optional fields missing from v1 and keeps all tasks on the next save", async () => {
    const store = openTaskStore();
    const completedTask = { ...legacyTask, id: "task-2", title: "Back up the board", completed: true };
    writeFileSync(store.filePath, JSON.stringify({ version: 1, tasks: [legacyTask, completedTask] }));

    expect(await store.list()).toEqual([{ ...legacyTask, completed: false }, completedTask]);
    await store.update(legacyTask.id, { description: "Compare checksums" });

    const expected = [
      { ...legacyTask, completed: false, description: "Compare checksums", updatedAt },
      completedTask,
    ];
    expect(await openTaskStore().list()).toEqual(expected);
    expect(JSON.parse(readFileSync(store.filePath, "utf8"))).toEqual({ version: 1, tasks: expected });
    expect(readdirSync(directory)).toEqual(["tasks.json"]);
  });

  it("loads known task fields from a v1 file with future additions and writes the v1 shape on edit", async () => {
    const store = openTaskStore();
    const contents = JSON.stringify({
      version: 1,
      futureBoardMetadata: { revision: 20 },
      tasks: [{
        ...legacyTask,
        sessionId: "session-1",
        futureHistory: ["task created"],
        checklist: [{ ...legacyTask.checklist[0], futureOwner: "user-2" }],
      }],
    });
    writeFileSync(store.filePath, contents);

    expect(await store.list()).toEqual([{ ...legacyTask, sessionId: "session-1", completed: false }]);
    expect(readFileSync(store.filePath, "utf8")).toBe(contents);

    const edited = await store.update(legacyTask.id, { completed: true });
    expect(await openTaskStore().list()).toEqual([edited]);
    expect(JSON.parse(readFileSync(store.filePath, "utf8"))).toEqual({ version: 1, tasks: [edited] });
  });

  it.each([
    { scenario: "truncated JSON", contents: '{"version":1,"tasks":[{"id":', error: SyntaxError },
    { scenario: "a future format version", contents: JSON.stringify({ version: 2, tasks: [legacyTask] }), error: /Unsupported or invalid Moshi Hub task store/u },
  ])("preserves $scenario and retries once the file is repaired", async ({ contents, error }) => {
    const store = openTaskStore();
    writeFileSync(store.filePath, contents);

    await expect(store.list()).rejects.toThrow(error);
    await expect(store.create({ title: "Do not overwrite history" })).rejects.toThrow(error);
    expect(readFileSync(store.filePath, "utf8")).toBe(contents);
    expect(readdirSync(directory)).toEqual(["tasks.json"]);

    writeFileSync(store.filePath, JSON.stringify({ version: 1, tasks: [legacyTask] }));
    expect(await store.list()).toEqual([{ ...legacyTask, completed: false }]);
  });
});

describe("Autopilot's dedicated SQLite storage", () => {
  const databasePath = () => join(directory, "moshi-autopilot.sqlite");

  function openAutopilot() {
    const database = new AutopilotDatabase(databasePath());
    databases.push(database);
    return { database, store: new AutopilotStore(database) };
  }

  it("upgrades v1 runs, persists the v2 overrides, and replays v2 over existing columns", () => {
    const { database, store } = openAutopilot();
    const project = store.saveProject({ name: "Release project", location: { kind: "local" }, path: directory });
    const legacyRun = store.createRun({
      id: "run-1", projectId: project.id, title: "Check build", goal: "Validate release artifacts",
      kind: "fix_ci", trigger: "manual", readOnly: true, backend: "claude", state: "queued",
      rounds: 0, maxRounds: 3, verifyRetries: 0, maxVerifyRetries: 2, reviewRetries: 0,
      maxReviewRetries: 1, unread: false, createdAt, updatedAt,
    });
    const settings = store.saveSettings({ maxConcurrentRuns: 4, preventSleep: false });
    database.db.exec(`
      ALTER TABLE autopilot_runs DROP COLUMN verify_commands_json;
      ALTER TABLE autopilot_runs DROP COLUMN cross_review_enabled;
      PRAGMA user_version = 1;
    `);
    database.close();

    const upgraded = openAutopilot();
    expect(upgraded.database.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: autopilotSchemaVersion });
    expect(upgraded.store.listProjects()).toEqual([project]);
    expect(upgraded.store.getRun(legacyRun.id)).toEqual(legacyRun);
    expect(upgraded.store.getSettings()).toEqual(settings);

    const newerRun = upgraded.store.createRun({
      ...legacyRun, id: "run-2", verifyCommands: ["npm test"], crossReviewEnabled: false,
    });
    upgraded.database.db.exec("PRAGMA user_version = 1");
    upgraded.database.close();

    const replayed = openAutopilot();
    expect(replayed.database.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: autopilotSchemaVersion });
    expect(replayed.database.db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(replayed.store.getRun(legacyRun.id)).toEqual(legacyRun);
    expect(replayed.store.getRun(newerRun.id)).toEqual(newerRun);
    expect(replayed.store.getSettings()).toEqual(settings);
  });

  it("refuses a future schema with an upgrade hint and preserves the existing project", () => {
    const { database, store } = openAutopilot();
    const project = store.saveProject({ name: "Existing project", location: { kind: "local" }, path: directory });
    const futureVersion = autopilotSchemaVersion + 1;
    database.db.exec(`PRAGMA user_version = ${futureVersion}`);
    database.close();
    const original = readFileSync(databasePath());

    expect(() => new AutopilotDatabase(databasePath())).toThrow(`数据库版本 ${futureVersion} 比当前应用新，请升级 ELO`);
    expect(readFileSync(databasePath())).toEqual(original);
    const raw = new DatabaseSync(databasePath(), { readOnly: true });
    try {
      expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: futureVersion });
      expect(raw.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(raw.prepare("SELECT id, name, path FROM autopilot_projects").all())
        .toEqual([{ id: project.id, name: project.name, path: directory }]);
    } finally {
      raw.close();
    }
  });

  it("reports malformed SQLite without overwriting the file", () => {
    const contents = Buffer.from("not a SQLite database".repeat(32));
    writeFileSync(databasePath(), contents);
    expect(() => new AutopilotDatabase(databasePath())).toThrow(/file is not a database/iu);
    expect(readFileSync(databasePath())).toEqual(contents);
  });

  it("falls back for malformed setting rows while retaining valid and unknown rows", () => {
    const { database, store } = openAutopilot();
    const insert = database.db.prepare("INSERT INTO autopilot_settings (key, value, updated_at) VALUES (?, ?, ?)");
    insert.run("maxConcurrentRuns", "4", createdAt);
    insert.run("preventSleep", '{"truncated":', createdAt);
    insert.run("defaultMaxRounds", '"many"', createdAt);
    insert.run("futureSchedulerPolicy", '{"version":2}', createdAt);
    database.close();

    const reopened = openAutopilot();
    expect(reopened.store.getSettings()).toEqual({ ...defaultAutopilotSettings, maxConcurrentRuns: 4 });
    reopened.store.saveSettings({ maxConcurrentRuns: 5 });
    expect(reopened.database.db.prepare("SELECT value FROM autopilot_settings WHERE key = 'futureSchedulerPolicy'").get())
      .toEqual({ value: '{"version":2}' });
  });
});

describe("shared Code Editor settings normalization", () => {
  it("fills missing settings from defaults and preserves supported legacy values", () => {
    expect(normalizeCodeEditorSettings({ fontSize: 17, tabSize: 4, autoSave: false })).toEqual({
      ...defaultCodeEditorSettings, fontSize: 17, tabSize: 4, autoSave: false,
    });
  });

  it("ignores future keys in the settings and nested provider maps", () => {
    expect(normalizeCodeEditorSettings({
      futurePreview: { mode: "split" },
      inlineAiModels: { openai: "  fixture-model ", futureProvider: "ignored" },
    })).toEqual({
      ...defaultCodeEditorSettings,
      inlineAiModels: { ...defaultCodeEditorSettings.inlineAiModels, openai: "fixture-model" },
    });
  });

  it("defaults malformed boolean and numeric options for arbitrary JSON input", () => {
    fc.assert(fc.property(
      fc.jsonValue().filter((value) => typeof value !== "boolean" && typeof value !== "number"),
      fc.jsonValue(),
      (malformed, futureField) => {
        expect(normalizeCodeEditorSettings({
          fontSize: malformed,
          autoSave: malformed,
          lspEnabled: malformed,
          futureField,
        })).toEqual(defaultCodeEditorSettings);
      },
    ), { seed: 20261202, numRuns: 100 });
  });
});
