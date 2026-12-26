import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  defaultAutopilotSettings,
  type AutopilotChangedEvent,
  type AutopilotRun,
} from "../../shared/autopilot-contracts";
import { CoreDatabase } from "../core/database";
import { AutopilotDatabase, autopilotSchemaVersion } from "./AutopilotDatabase";
import { AutopilotStore, type SqliteDatabaseLike } from "./AutopilotStore";
import { AUTOPILOT_SCHEMA_SQL } from "./schema";

function createRawDbStore(): { store: AutopilotStore; close: () => void } {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(AUTOPILOT_SCHEMA_SQL);
  const wrapper: SqliteDatabaseLike = {
    db,
    transaction<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return {
    store: new AutopilotStore(wrapper),
    close: () => db.close(),
  };
}

function makeRun(overrides: Partial<AutopilotRun> & { id: string; projectId: string }): AutopilotRun {
  const now = new Date().toISOString();
  return {
    title: "Fix failing test",
    goal: "Investigate and fix failing unit test",
    kind: "fix_ci",
    trigger: "manual",
    readOnly: false,
    backend: "claude",
    state: "queued",
    rounds: 0,
    maxRounds: 20,
    verifyRetries: 0,
    maxVerifyRetries: 4,
    reviewRetries: 0,
    maxReviewRetries: 2,
    unread: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("AutopilotStore", () => {
  it("schedules and recovers past 500 newer results and skips blocked FIFO entries before LIMIT", () => {
    const { store, close } = createRawDbStore();
    try {
      const projectId = store.saveProject({ name: "repo", location: { kind: "local" }, path: "/tmp/repo" }).id;
      const remote = store.saveProject({ name: "ssh", location: { kind: "ssh", hostId: "slow" }, path: "/tmp/repo" });
      const run = (id: string, overrides: Partial<AutopilotRun> = {}) =>
        store.createRun(makeRun({ id, projectId, createdAt: "2026-01-01T00:00:00Z", ...overrides }));
      run("ssh", { projectId: remote.id });
      run("old");
      run("running", { state: "running" });
      run("limited", { state: "rate_limited" });
      run("locked", { state: "inbox_ready", worktree: {
        mode: "direct_lock", repoPath: "/tmp/repo", workPath: "/tmp/repo", location: { kind: "local" },
      } });
      for (let i = 0; i < 512; ++i) run("history-" + i, { state: "silent_done" });
      run("new");
      expect(store.listQueuedRunIds(3)).toEqual(["ssh", "old", "new"]);
      expect(store.listQueuedRunIds(1, ["old"], ["slow"])).toEqual(["new"]);
      expect(store.listRecoverableRuns().map((r) => r.id)).toEqual(["running", "limited"]);
      expect(store.listDirectLockCandidates().map((r) => r.id)).toEqual(["locked"]);
    } finally { close(); }
  });

  it("works with both raw DatabaseSync and CoreDatabase", () => {
    const raw = createRawDbStore();
    try {
      const p1 = raw.store.saveProject({
        name: "Local Repo",
        location: { kind: "local" },
        path: "/tmp/repo",
      });
      expect(raw.store.getProject(p1.id)?.name).toBe("Local Repo");
    } finally {
      raw.close();
    }

    const core = new CoreDatabase(":memory:");
    try {
      core.db.exec(AUTOPILOT_SCHEMA_SQL);
      const store = new AutopilotStore(core);
      const p2 = store.saveProject({
        name: "CoreDB Repo",
        location: { kind: "local" },
        path: "/tmp/core-repo",
      });
      expect(store.getProject(p2.id)?.name).toBe("CoreDB Repo");
    } finally {
      core.close();
    }
  });

  it("supports onChange subscriptions, unsubscribe, and isolates listener failures", () => {
    const { store, close } = createRawDbStore();
    try {
      const events: AutopilotChangedEvent[] = [];
      const unsubThrowing = store.onChange(() => {
        throw new Error("boom");
      });
      const unsub = store.onChange((ev) => events.push(ev));

      const forge = store.saveForge({
        kind: "github",
        name: "GitHub",
        baseUrl: "github.com",
        authMode: "cli",
      });
      expect(events).toHaveLength(1);
      expect(events[0].reason).toBe("forge:created");

      unsub();
      unsubThrowing();

      store.deleteForge(forge.id);
      expect(events).toHaveLength(1);
    } finally {
      close();
    }
  });

  it("performs Forge CRUD and preserves createdAt and hasToken on update", () => {
    const { store, close } = createRawDbStore();
    try {
      const created = store.saveForge({
        id: "forge-gl",
        kind: "gitlab",
        name: "Internal GitLab",
        baseUrl: "https://gitlab.internal.example.com",
        authMode: "token",
        hasToken: true,
        createdAt: "2026-01-01T00:00:00.000Z",
      });

      expect(created.hasToken).toBe(true);
      expect(store.listForges()).toHaveLength(1);

      const updated = store.saveForge({
        id: "forge-gl",
        kind: "gitlab",
        name: "Internal GitLab v2",
        baseUrl: "https://gitlab.internal.example.com",
        authMode: "token",
      });

      expect(updated.name).toBe("Internal GitLab v2");
      expect(updated.createdAt).toBe("2026-01-01T00:00:00.000Z");
      expect(updated.hasToken).toBe(true);

      expect(store.deleteForge("forge-gl")).toBe(true);
      expect(store.deleteForge("forge-gl")).toBe(false);
      expect(store.getForge("forge-gl")).toBeUndefined();
    } finally {
      close();
    }
  });

  it("performs Project CRUD for local and SSH locations and enforces constraints", () => {
    const { store, close } = createRawDbStore();
    try {
      const localProj = store.saveProject({
        id: "p-local",
        name: "Moshi Hub",
        location: { kind: "local" },
        path: "/Users/dev/moshi",
        verifyCommands: ["npm run typecheck", "npm test"],
        symlinks: ["node_modules"],
        copyIgnored: [".env"],
        setupCommands: ["npm run prepare"],
        crossReviewEnabled: true,
        crossReviewBackend: "codex",
        crossReviewSpec: "Only P0/P1",
      });

      const sshProj = store.saveProject({
        id: "p-ssh",
        name: "GPU Cluster",
        location: { kind: "ssh", hostId: "host-a100" },
        path: "/srv/train",
        isolation: "direct_lock",
        forge: {
          forgeId: "forge-1",
          kind: "gitlab",
          repoPath: "ml/train",
          baseUrl: "https://gitlab.internal",
        },
        defaultBackend: "codex",
        defaultEffort: "high",
      });

      expect(store.listProjects().map((p) => p.id)).toEqual(["p-local", "p-ssh"]);
      expect(store.getProject(localProj.id)?.verifyCommands).toEqual(["npm run typecheck", "npm test"]);
      expect(store.getProject(sshProj.id)?.location).toEqual({ kind: "ssh", hostId: "host-a100" });
      expect(store.getProject(sshProj.id)?.forge?.repoPath).toBe("ml/train");

      // Invalid SSH project with empty hostId should fail CHECK constraint
      expect(() =>
        store.saveProject({
          name: "Broken SSH",
          location: { kind: "ssh", hostId: "" },
          path: "/srv/broken",
        }),
      ).toThrow();
    } finally {
      close();
    }
  });

  it("performs Loop CRUD, markLoopTriggered, and preserves runs when loop is deleted", () => {
    const { store, close } = createRawDbStore();
    try {
      const project = store.saveProject({
        id: "p1",
        name: "App",
        location: { kind: "local" },
        path: "/tmp/app",
      });

      const loop = store.saveLoop({
        id: "loop-ci",
        projectId: project.id,
        name: "CI Watcher",
        runKind: "fix_ci",
        triggerKind: "watcher",
        prompt: "Fix failed pipeline",
        intervalMinutes: 0, // clamped to 1
        watcher: { kind: "forge_ci_failed", branch: "main" },
      });

      expect(loop.intervalMinutes).toBe(1);
      expect(store.listLoops(project.id)).toHaveLength(1);
      expect(store.listLoops("other-project")).toHaveLength(0);

      const triggeredWithError = store.markLoopTriggered(loop.id, "fp-1", "API timeout");
      expect(triggeredWithError?.lastFingerprint).toBe("fp-1");
      expect(triggeredWithError?.lastError).toBe("API timeout");
      expect(triggeredWithError?.lastTriggeredAt).toBeTruthy();

      // Next successful trigger clears lastError and updates fingerprint
      const triggeredOk = store.markLoopTriggered(loop.id, "fp-2");
      expect(triggeredOk?.lastFingerprint).toBe("fp-2");
      expect(triggeredOk?.lastError).toBeUndefined();

      expect(store.markLoopTriggered("missing-loop", "fp-3")).toBeUndefined();

      // Attach a run to the loop, then delete the loop: run stays with loopId cleared
      store.createRun(makeRun({ id: "r1", projectId: project.id, loopId: loop.id, fingerprint: "fp-2" }));
      expect(store.deleteLoop(loop.id)).toBe(true);
      const survivingRun = store.getRun("r1");
      expect(survivingRun).toBeDefined();
      expect(survivingRun?.loopId).toBeUndefined();
    } finally {
      close();
    }
  });

  it("manages Runs, queries (active/inbox/list/taskLinks/fingerprint), and cascade deletes", () => {
    const { store, close } = createRawDbStore();
    try {
      const p1 = store.saveProject({ id: "p1", name: "P1", location: { kind: "local" }, path: "/tmp/p1" });
      const p2 = store.saveProject({ id: "p2", name: "P2", location: { kind: "local" }, path: "/tmp/p2" });
      const loop = store.saveLoop({
        id: "l1",
        projectId: p1.id,
        name: "Watcher",
        runKind: "fix_ci",
        triggerKind: "watcher",
        prompt: "Fix",
      });

      const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
      const nowIso = new Date().toISOString();

      store.createRun(
        makeRun({
          id: "r-old-fp",
          projectId: p1.id,
          loopId: loop.id,
          fingerprint: "fp-old",
          state: "silent_done",
          createdAt: oldIso,
          updatedAt: oldIso,
        }),
      );
      store.createRun(
        makeRun({
          id: "r-active",
          projectId: p1.id,
          loopId: loop.id,
          taskId: "task-1",
          fingerprint: "fp-new",
          state: "running",
          createdAt: "2026-06-01T10:00:00.000Z",
          updatedAt: "2026-06-01T10:05:00.000Z",
        }),
      );
      store.createRun(
        makeRun({
          id: "r-inbox-read",
          projectId: p1.id,
          taskId: "task-1",
          state: "inbox_ready",
          unread: false,
          createdAt: "2026-06-02T10:00:00.000Z",
          updatedAt: "2026-06-02T10:05:00.000Z",
        }),
      );
      store.createRun(
        makeRun({
          id: "r-inbox-unread",
          projectId: p2.id,
          taskId: "task-2",
          state: "inbox_ready",
          unread: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        }),
      );
      store.createRun(
        makeRun({
          id: "r-recent-fp",
          projectId: p1.id,
          loopId: loop.id,
          fingerprint: "fp-recent",
          state: "failed",
          createdAt: nowIso,
          updatedAt: nowIso,
        }),
      );

      expect(store.activeRuns().map((r) => r.id)).toEqual(["r-active"]);
      // Unread inbox runs come before read ones
      expect(store.inboxRuns().map((r) => r.id)).toEqual(["r-inbox-unread", "r-inbox-read"]);
      expect(store.listRuns({ projectId: p2.id }).map((r) => r.id)).toEqual(["r-inbox-unread"]);
      expect(store.listRuns({ state: ["running", "failed"] }).map((r) => r.id)).toEqual([
        "r-recent-fp",
        "r-active",
      ]);
      expect(store.listRuns({ state: [] })).toEqual([]);
      expect(store.listRuns({ limit: 2 })).toHaveLength(2);

      // Fingerprint dedup
      expect(store.hasRecentFingerprint(loop.id, "fp-recent")).toBe(true);
      expect(store.hasRecentFingerprint(loop.id, "fp-old")).toBe(false);
      expect(store.hasRecentFingerprint(loop.id, "fp-unknown")).toBe(false);

      // taskLinks picks the latest run for task-1 ("r-inbox-read") and task-2 ("r-inbox-unread")
      const links = store.taskLinks();
      expect(links).toHaveLength(2);
      expect(links.find((l) => l.taskId === "task-1")?.runId).toBe("r-inbox-read");
      expect(links.find((l) => l.taskId === "task-2")?.runId).toBe("r-inbox-unread");

      // updateRun merges and allows clearing optional fields
      const updated = store.updateRun("r-active", {
        state: "rate_limited",
        rateLimitResetsAt: "2026-06-01T11:00:00.000Z",
        rounds: 3,
      });
      expect(updated?.state).toBe("rate_limited");
      expect(updated?.rateLimitResetsAt).toBe("2026-06-01T11:00:00.000Z");

      const cleared = store.updateRun("r-active", {
        state: "running",
        rateLimitResetsAt: undefined,
      });
      expect(cleared?.rateLimitResetsAt).toBeUndefined();
      expect(store.updateRun("non-existent", { state: "failed" })).toBeUndefined();

      // Deleting project cascades its runs and loops
      expect(store.deleteProject(p1.id)).toBe(true);
      expect(store.getRun("r-active")).toBeUndefined();
      expect(store.listLoops(p1.id)).toEqual([]);
      expect(store.getRun("r-inbox-unread")).toBeDefined();
    } finally {
      close();
    }
  });

  it("manages Events, Findings, Decisions, Approvals, Comments, SubWorkers and getRunDetail", () => {
    const { store, close } = createRawDbStore();
    try {
      const project = store.saveProject({
        id: "p1",
        name: "Repo",
        location: { kind: "local" },
        path: "/tmp/repo",
      });
      store.createRun(makeRun({ id: "run-1", projectId: project.id, state: "running" }));

      // Events
      store.appendEvent("run-1", { kind: "state", title: "Event 1" });
      store.appendEvent("run-1", { kind: "turn", title: "Event 2", detail: "Turn details" });
      store.appendEvent("run-1", { kind: "verify", title: "Event 3" });
      expect(store.listEvents("run-1").map((e) => e.title)).toEqual(["Event 1", "Event 2", "Event 3"]);
      expect(store.listEvents("run-1", 2).map((e) => e.title)).toEqual(["Event 2", "Event 3"]);

      // Findings
      const f = store.addFinding({
        runId: "run-1",
        severity: "high",
        title: "SQL injection",
        file: "src/db.ts",
        line: 42,
        evidence: "Unescaped string interpolation",
        reproduced: true,
      });
      expect(store.listFindings("run-1")).toEqual([f]);

      // Decisions
      const d1 = store.createDecision({
        runId: "run-1",
        title: "Choose migration",
        question: "Drop legacy column?",
        options: ["Yes", "Keep"],
      });
      const d2 = store.createDecision({
        runId: "run-1",
        title: "Cancel me",
        question: "Proceed?",
      });
      expect(store.listOpenDecisions()).toHaveLength(2);

      const answered = store.answerDecision(d1.id, "Yes", "mobile");
      expect(answered?.status).toBe("answered");
      expect(answered?.answer).toBe("Yes");
      expect(answered?.answeredBy).toBe("mobile");
      // Second answer on already-answered decision returns undefined
      expect(store.answerDecision(d1.id, "Keep", "desktop")).toBeUndefined();

      const cancelled = store.cancelDecision(d2.id);
      expect(cancelled?.status).toBe("cancelled");
      expect(store.listOpenDecisions()).toHaveLength(0);

      // Approvals
      const a1 = store.createApproval({
        runId: "run-1",
        title: "git push",
        detail: "git push origin moshi/ap-1234",
        risk: "hard_floor",
      });
      expect(store.listOpenApprovals()).toHaveLength(1);
      const decided = store.decideApproval(a1.id, "approved", "desktop");
      expect(decided?.status).toBe("approved");
      expect(decided?.decidedBy).toBe("desktop");
      expect(store.decideApproval(a1.id, "denied", "mobile")).toBeUndefined();
      expect(store.listOpenApprovals()).toHaveLength(0);

      // Comments
      const c1 = store.addComment({
        runId: "run-1",
        filePath: "src/app.ts",
        line: 10,
        side: "new",
        body: "Handle null case",
      });
      const c2 = store.addComment({
        runId: "run-1",
        filePath: "src/app.ts",
        line: 25,
        side: "old",
        body: "Remove unused helper",
      });
      expect(store.markCommentsSent("run-1", [c1.id])).toBe(1);
      expect(store.markCommentsSent("run-1", [])).toBe(0);
      expect(store.listComments("run-1").find((c) => c.id === c1.id)?.status).toBe("sent");
      expect(store.deleteComment(c2.id)).toBe(true);
      expect(store.deleteComment("missing")).toBe(false);
      expect(store.listComments("run-1")).toHaveLength(1);

      // SubWorkers
      const w = store.createSubWorker({
        parentRunId: "run-1",
        backend: "codex",
        prompt: "Audit diff",
        readOnly: true,
        cwd: "/tmp/wt",
        state: "running",
      });
      const wDone = store.updateSubWorker(w.id, {
        state: "completed",
        result: "LGTM",
        finishedAt: "2026-06-01T12:00:00.000Z",
      });
      expect(wDone?.state).toBe("completed");
      expect(store.getSubWorker(w.id)?.result).toBe("LGTM");
      expect(store.updateSubWorker("missing", { state: "failed" })).toBeUndefined();

      // getRunDetail aggregates everything
      const detail = store.getRunDetail("run-1");
      expect(detail).toBeDefined();
      expect(detail?.events).toHaveLength(3);
      expect(detail?.findings).toHaveLength(1);
      expect(detail?.decisions).toHaveLength(2);
      expect(detail?.approvals).toHaveLength(1);
      expect(detail?.comments).toHaveLength(1);
      expect(detail?.subWorkers).toHaveLength(1);
      expect(store.getRunDetail("missing-run")).toBeUndefined();
    } finally {
      close();
    }
  });

  it("persists and merges AutopilotSettings with defaults", () => {
    const { store, close } = createRawDbStore();
    try {
      expect(store.getSettings()).toEqual(defaultAutopilotSettings);

      const saved = store.saveSettings({
        maxConcurrentRuns: 5,
        proxy: "http://127.0.0.1:7890",
        preventSleep: false,
      });
      expect(saved.maxConcurrentRuns).toBe(5);
      expect(saved.proxy).toBe("http://127.0.0.1:7890");
      expect(saved.preventSleep).toBe(false);
      expect(saved.defaultBackend).toBe(defaultAutopilotSettings.defaultBackend);

      // Clearing proxy removes it
      const clearedProxy = store.saveSettings({ proxy: "" });
      expect(clearedProxy.proxy).toBeUndefined();
    } finally {
      close();
    }
  });

  it("migrates saved Claude defaults and loop overrides without rewriting run history", () => {
    const db = new AutopilotDatabase(":memory:");
    try {
      const before = new AutopilotStore(db);
      const project = before.saveProject({
        name: "Legacy repo", path: "/tmp/legacy", location: { kind: "local" },
        defaultBackend: "claude", defaultModel: "claude-model", defaultEffort: "high", crossReviewBackend: "claude",
      });
      const loop = before.saveLoop({
        projectId: project.id, name: "Nightly", prompt: "Check status", runKind: "audit", triggerKind: "continuous",
        backend: "claude", model: "claude-model", effort: "high",
      });
      const current = before.saveProject({
        name: "Current repo", path: "/tmp/current", location: { kind: "local" }, defaultModel: "codex-model",
      });
      const run = before.createRun(makeRun({ id: "r1", projectId: project.id, backend: "claude", model: "claude-model" }));
      before.saveSettings({ defaultBackend: "claude", defaultCrossReviewBackend: "claude", maxConcurrentRuns: 2 });

      const after = new AutopilotStore(db);
      expect(after.getSettings()).toMatchObject({ defaultBackend: "codex", defaultCrossReviewBackend: "codex", maxConcurrentRuns: 2 });
      expect(after.getProject(project.id)).toEqual({
        ...project, defaultBackend: "codex", defaultModel: undefined, defaultEffort: undefined, crossReviewBackend: undefined,
      });
      expect(after.getLoop(loop.id)).toEqual({ ...loop, backend: "codex", model: undefined, effort: undefined });
      expect(after.getProject(current.id)).toEqual({ ...current, defaultBackend: "codex" });
      expect(after.getRun(run.id)).toEqual(run);
      expect(new AutopilotStore(db).listProjects()).toEqual(after.listProjects());
    } finally {
      db.close();
    }
  });

  it("persists and hydrates per-run verifyCommands and crossReviewEnabled across CRUD", () => {
    const db = new AutopilotDatabase(":memory:");
    try {
      expect(autopilotSchemaVersion).toBe(2);
      const versionRow = db.db.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(versionRow.user_version).toBe(2);

      const store = new AutopilotStore(db);
      const project = store.saveProject({
        id: "proj-v2",
        name: "Repo",
        location: { kind: "local" },
        path: "/tmp/repo",
      });

      const runWithOverrides = store.createRun(
        makeRun({
          id: "run-overrides",
          projectId: project.id,
          verifyCommands: ["npm run lint", "npm test"],
          crossReviewEnabled: true,
        }),
      );
      expect(runWithOverrides.verifyCommands).toEqual(["npm run lint", "npm test"]);
      expect(runWithOverrides.crossReviewEnabled).toBe(true);

      // Explicitly empty verifyCommands array and false crossReviewEnabled are preserved
      const runDisabled = store.createRun(
        makeRun({
          id: "run-disabled",
          projectId: project.id,
          verifyCommands: [],
          crossReviewEnabled: false,
        }),
      );
      expect(runDisabled.verifyCommands).toEqual([]);
      expect(runDisabled.crossReviewEnabled).toBe(false);

      // Defaults omitted when not set
      const runDefault = store.createRun(
        makeRun({
          id: "run-default",
          projectId: project.id,
        }),
      );
      expect(runDefault.verifyCommands).toBeUndefined();
      expect(runDefault.crossReviewEnabled).toBeUndefined();

      // listRuns hydrates all fields properly
      const listed = store.listRuns({ projectId: project.id });
      expect(listed.find((r) => r.id === "run-overrides")?.verifyCommands).toEqual([
        "npm run lint",
        "npm test",
      ]);
      expect(listed.find((r) => r.id === "run-disabled")?.verifyCommands).toEqual([]);
      expect(listed.find((r) => r.id === "run-disabled")?.crossReviewEnabled).toBe(false);

      // updateRun updates and clears overrides
      const updated = store.updateRun("run-default", {
        verifyCommands: ["pytest -q"],
        crossReviewEnabled: true,
      });
      expect(updated?.verifyCommands).toEqual(["pytest -q"]);
      expect(updated?.crossReviewEnabled).toBe(true);

      const cleared = store.updateRun("run-default", {
        verifyCommands: undefined,
        crossReviewEnabled: undefined,
      });
      expect(cleared?.verifyCommands).toBeUndefined();
      expect(cleared?.crossReviewEnabled).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("cleanly migrates an existing v1 AutopilotDatabase to v2 without losing existing runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-ap-mig-"));
    const dbPath = join(dir, "autopilot.sqlite");
    try {
      // Seed a legacy v1 database whose autopilot_runs table lacks verify_commands_json & cross_review_enabled.
      const legacy = new DatabaseSync(dbPath);
      try {
        legacy.exec("PRAGMA foreign_keys = ON");
        const v1Sql = AUTOPILOT_SCHEMA_SQL.replace(
          "  verify_commands_json TEXT,\n  cross_review_enabled INTEGER CHECK (cross_review_enabled IS NULL OR cross_review_enabled IN (0, 1)),\n",
          "",
        );
        legacy.exec(v1Sql);
        legacy.exec("PRAGMA user_version = 1");
        legacy
          .prepare(
            `INSERT INTO autopilot_projects (id, name, location_kind, path, default_backend, created_at, updated_at)
             VALUES ('p1', 'Legacy', 'local', '/tmp/legacy', 'codex', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          )
          .run();
        legacy
          .prepare(
            `INSERT INTO autopilot_runs (
               id, project_id, title, goal, kind, trigger, read_only, backend, state,
               rounds, max_rounds, verify_retries, max_verify_retries, review_retries, max_review_retries,
               unread, created_at, updated_at
             ) VALUES (
               'r-v1', 'p1', 'Old Run', 'Do stuff', 'general', 'manual', 0, 'codex', 'queued',
               0, 20, 0, 4, 0, 2,
               0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
             )`,
          )
          .run();
      } finally {
        legacy.close();
      }

      // Opening AutopilotDatabase runs migration v2 cleanly.
      const upgraded = new AutopilotDatabase(dbPath);
      try {
        const versionRow = upgraded.db
          .prepare("PRAGMA user_version")
          .get() as { user_version: number };
        expect(versionRow.user_version).toBe(2);

        const store = new AutopilotStore(upgraded);
        const existing = store.getRun("r-v1");
        expect(existing).toBeDefined();
        expect(existing?.title).toBe("Old Run");
        expect(existing?.verifyCommands).toBeUndefined();
        expect(existing?.crossReviewEnabled).toBeUndefined();

        const updated = store.updateRun("r-v1", {
          verifyCommands: ["cargo test"],
          crossReviewEnabled: true,
        });
        expect(updated?.verifyCommands).toEqual(["cargo test"]);
        expect(updated?.crossReviewEnabled).toBe(true);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
