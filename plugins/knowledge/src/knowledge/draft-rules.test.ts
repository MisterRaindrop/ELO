import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandRuns, ExperienceDrafter, filterEngineeringPairs, isNoiseFailurePair } from "./experience";
import { DEFAULT_DRAFT_RULES, isIgnoredBotSession, loadDraftStats, saveDraftRules } from "./draft-rules";
import { PendingStore } from "./pending";
import { KnowledgeRepo } from "./repo";
import { KnowledgeService } from "./service";
import { call, createFakeHost, createFakeRaw, fakeSummary, result, type FakeHost } from "./testing";
import { createRedactor } from "../redact/redactor";
import { createKnowledgeWorker } from "../worker";

function run(command: string, exitCode: number, output: string) {
  return [call(command), result(output, exitCode)];
}

let host: FakeHost | undefined;

afterEach(async () => {
  if (host) {
    await host.cleanup();
    host = undefined;
  }
});

describe("draft rules, source preservation and pending deduplication", () => {
  it("skips automated bot patrol sessions by path or title prefix unless forced", async () => {
    expect(isIgnoredBotSession({ title: "Look around apache/arrow", cwd: "/Users/me/repo", project: "apache/arrow" }, DEFAULT_DRAFT_RULES)).toBe(true);
    expect(isIgnoredBotSession({ title: "Check open PRs", cwd: "/Users/me/.orca/bots/f", project: "apache/arrow" }, DEFAULT_DRAFT_RULES)).toBe(true);
    expect(isIgnoredBotSession({ title: "Fix Keychain truncation", cwd: "/Users/me/github/moshihub", project: "moshihub" }, DEFAULT_DRAFT_RULES)).toBe(false);

    host = await createFakeHost();
    const raw = createFakeRaw();
    const redact = createRedactor({ key: "test-key" });
    raw.redact = async (text) => redact(text);
    const repo = new KnowledgeRepo(join(host.dataDirPath, "knowledge"), async () => "");
    const pending = new PendingStore(join(host.dataDirPath, "pending"));
    const service = new KnowledgeService(host, raw, repo, pending);
    let modelCalls = 0;
    host.model.complete = async () => {
      modelCalls += 1;
      return JSON.stringify({ title: "强制提炼结果", problem: "p", steps: ["s"], tags: ["t"] });
    };
    const drafter = new ExperienceDrafter({ host, raw, service });

    const botSession = fakeSummary({
      id: "local/claude/019c8e14-7b24-4a91-b802-8689e7a2c001",
      title: "Look around apache/arrow PRs",
      cwd: "/Users/me/.orca/bots/f",
      project: "apache/arrow",
    });
    raw.sessions.push(botSession);
    raw.records.set(botSession.id, [
      ...run('gh pr list --search "review-requested:@me"', 2, "blocked by hook"),
      ...run("gh pr list -R apache/arrow --search 'review-requested:@me'", 0, "#44821"),
    ]);

    expect(await drafter.draftFromSession(botSession)).toBeUndefined();
    expect(modelCalls).toBe(0);
    expect((await loadDraftStats(host)).skippedBots).toBe(1);

    // Manual force still drafts when requested by user.
    const forced = await drafter.draftFromSession(botSession, { force: true });
    expect(forced?.status).toBe("added");
    expect(modelCalls).toBe(1);
  });

  it("merges duplicate pending experience sessions into one draft and preserves real session IDs", async () => {
    host = await createFakeHost();
    const raw = createFakeRaw();
    const redact = createRedactor({ key: "test-key" });
    raw.redact = async (text) => redact(text);
    const repo = new KnowledgeRepo(join(host.dataDirPath, "knowledge"), async () => "");
    const pending = new PendingStore(join(host.dataDirPath, "pending"));
    const service = new KnowledgeService(host, raw, repo, pending);
    let modelCalls = 0;
    host.model.complete = async () => {
      modelCalls += 1;
      return JSON.stringify({
        title: "受限 Bash Hook 下使用单引号执行 gh 查询",
        problem: "双引号被拦截",
        steps: ["改用单引号"],
        tags: ["GitHub CLI", "Bash Hook"],
        keywords: ["gh pr list", "PreToolUse:Bash"],
      });
    };
    const drafter = new ExperienceDrafter({ host, raw, service });

    const s1 = fakeSummary({
      id: "local/claude/019c8e14-7b24-4a91-b802-8689e7a2c001",
      title: "排查 docker buildx musl 编译失败",
      project: "apache/arrow",
    });
    const s2 = fakeSummary({
      id: "local/codex/019c8e21-33a0-4f12-901a-77a1b9d4e202",
      title: "修复 docker buildx musl 交叉编译报错",
      project: "apache/arrow",
    });
    raw.sessions.push(s1, s2);
    for (const session of [s1, s2]) {
      raw.records.set(session.id, [
        ...run("docker buildx build --platform linux/arm64 .", 1, "exec format error: binfmt_misc missing"),
        ...run("docker buildx build --platform linux/arm64 --builder multi .", 0, "built"),
      ]);
    }

    const first = await drafter.draftFromSession(s1);
    expect(first?.status).toBe("added");
    expect(modelCalls).toBe(1);

    // Second session hits pre-LLM commandSignature deduplication and merges sources without another LLM call.
    const second = await drafter.draftFromSession(s2);
    expect(second?.status).toBe("duplicate");
    expect(modelCalls).toBe(1);

    const items = await service.listPending();
    expect(items).toHaveLength(1);
    expect(items[0].sources).toEqual([s1.id, s2.id]);
    // Merging provenance must not bump content revision (prevents false edit conflicts).
    expect(items[0].revision).toBe(1);
    expect((await loadDraftStats(host)).mergedDuplicates).toBe(1);

    // Generic runner commands with distinct titles must NOT collide pre-LLM.
    const g1 = fakeSummary({
      id: "local/claude/019c8e31-33a0-4f12-901a-77a1b9d4e301",
      title: "修复数据库连接池超时测试",
      project: "moshihub",
    });
    const g2 = fakeSummary({
      id: "local/claude/019c8e32-33a0-4f12-901a-77a1b9d4e302",
      title: "排查 SSH 密钥权限检查单测失败",
      project: "moshihub",
    });
    raw.sessions.push(g1, g2);
    raw.records.set(g1.id, [...run("npx vitest run db.test.ts", 1, "timeout"), ...run("npx vitest run db.test.ts", 0, "ok")]);
    raw.records.set(g2.id, [...run("npx vitest run ssh.test.ts", 1, "EACCES"), ...run("npx vitest run ssh.test.ts", 0, "ok")]);
    let genericCalls = 0;
    host.model.complete = async () => {
      genericCalls += 1;
      return JSON.stringify({
        title: genericCalls === 1 ? "数据库连接池测试需设置超时阈值" : "SSH 密钥单测需要 0600 文件权限",
        problem: "p",
        steps: ["s"],
        tags: [genericCalls === 1 ? "DB" : "SSH"],
      });
    };
    const r1 = await drafter.draftFromSession(g1);
    const r2 = await drafter.draftFromSession(g2);
    expect(r1?.status).toBe("added");
    expect(r2?.status).toBe("added");
    expect(genericCalls).toBe(2);

    // Still redacts untrusted secrets smuggled into sources.
    const smuggled = await service.propose({
      kind: "experience",
      action: "create",
      title: "手工提交",
      body: "body",
      tags: [],
      hosts: ["local"],
      sources: [s1.id, ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("-")],
      origin: "mcp",
    });
    expect(smuggled.status).toBe("added");
    if (smuggled.status === "added") {
      expect(smuggled.item.sources[0]).toBe(s1.id);
      expect(smuggled.item.sources[1]).toMatch(/^\[已脱敏:api-key:/u);
    }
  });

  it("returns fail->succeed evidence pairs in pending.get and persists draftRules via panel RPC", async () => {
    host = await createFakeHost();
    const raw = createFakeRaw();
    const session = fakeSummary({
      id: "local/claude/019c8e14-7b24-4a91-b802-8689e7a2c099",
      hostId: "local",
      title: "调试 Keychain 长度截断",
    });
    raw.sessions.push(session);
    raw.records.set(session.id, [
      ...run("security add-generic-password -U -w", 1, "truncated to 128 bytes"),
      ...run("security add-generic-password -U -X hex", 0, "stored 164 bytes"),
    ]);

    const worker = createKnowledgeWorker(host, raw);
    try {
      await worker.callMcpTool("kb_propose_entry", {
        title: "Keychain 写入超长密钥",
        body: "## 步骤\n\n使用 security -i",
        sources: [session.id],
      }, { label: "Claude" });

      const listed = await worker.handlePanelRequest("pending.list", {}) as { items: Array<{ id: string; sourceCount: number }> };
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0].sourceCount).toBe(1);

      const detail = await worker.handlePanelRequest("pending.get", { id: listed.items[0].id }) as {
        sources: Array<{ id: string; missing?: boolean; evidence?: Array<{ failedCommand: string; succeededCommand: string }> }>;
      };
      expect(detail.sources).toHaveLength(1);
      expect(detail.sources[0].id).toBe(session.id);
      expect(detail.sources[0].missing).toBeUndefined();
      expect(detail.sources[0].evidence?.[0]?.failedCommand).toContain("security add-generic-password");
      expect(detail.sources[0].evidence?.[0]?.succeededCommand).toContain("security add-generic-password -U -X");

      const updated = await worker.handlePanelRequest("draftRules.set", {
        autoDraftEnabled: false,
        filterHarnessNoise: true,
        skipBotSessions: false,
        mergePendingDuplicates: true,
        ignorePathPatterns: ["/.orca/bots/"],
        ignoreTitlePrefixes: ["Look around"],
      }) as { rules: { autoDraftEnabled: boolean; skipBotSessions: boolean } };
      expect(updated.rules.autoDraftEnabled).toBe(false);
      expect(updated.rules.skipBotSessions).toBe(false);

      const loaded = await worker.handlePanelRequest("draftRules.get", {}) as { rules: { autoDraftEnabled: boolean; skipBotSessions: boolean } };
      expect(loaded.rules.autoDraftEnabled).toBe(false);
      expect(loaded.rules.skipBotSessions).toBe(false);
    } finally {
      await worker.dispose();
    }
  });

  it("filters AI hook/sandbox and trivial inspection noise before calling the model, and respects autoDraftEnabled", async () => {
    const hookPair = {
      failed: { command: 'gh pr list --search "author:@me"', ok: false, output: "Blocked by PreToolUse:Bash hook: double quotes disallowed", index: 0 },
      succeeded: { command: "gh pr list -R apache/arrow --search 'author:@me'", ok: true, output: "#100", index: 2 },
    };
    const lsTypoPair = {
      failed: { command: "ls /wrong/path", ok: false, output: "ls: /wrong/path: No such file or directory", index: 0 },
      succeeded: { command: "ls /right/path", ok: true, output: "README.md", index: 2 },
    };
    const realBuildPair = {
      failed: { command: "cargo build --target x86_64-unknown-linux-musl", ok: false, output: "linker x86_64-linux-musl-gcc not found", index: 0 },
      succeeded: { command: "cargo build --target x86_64-unknown-linux-musl --release", ok: true, output: "Finished", index: 2 },
    };
    expect(isNoiseFailurePair(hookPair)).toBe(true);
    expect(isNoiseFailurePair(lsTypoPair)).toBe(true);
    expect(isNoiseFailurePair(realBuildPair)).toBe(false);
    expect(filterEngineeringPairs([hookPair, lsTypoPair, realBuildPair])).toEqual([realBuildPair]);

    host = await createFakeHost();
    const raw = createFakeRaw();
    const repo = new KnowledgeRepo(join(host.dataDirPath, "knowledge"), async () => "");
    const pending = new PendingStore(join(host.dataDirPath, "pending"));
    const service = new KnowledgeService(host, raw, repo, pending);
    let modelCalls = 0;
    host.model.complete = async () => {
      modelCalls += 1;
      return JSON.stringify({ title: "手动提炼", problem: "p", steps: ["s"], tags: ["t"] });
    };
    const drafter = new ExperienceDrafter({ host, raw, service });

    const noisySession = fakeSummary({ id: "local/claude/019c8e99-1111-4444-8888-000000000001", title: "查 PR 列表" });
    raw.sessions.push(noisySession);
    raw.records.set(noisySession.id, [
      ...run('gh pr list --search "review-requested:@me"', 2, "Blocked by PreToolUse:Bash hook (double quotes disallowed)"),
      ...run("gh pr list -R apache/arrow --search 'review-requested:@me'", 0, "#42"),
    ]);

    expect(await drafter.draftFromSession(noisySession)).toBeUndefined();
    expect(modelCalls).toBe(0);
    expect((await loadDraftStats(host)).skippedNoise).toBe(1);

    // Turning off autoDraftEnabled skips real engineering sessions automatically, but manual force still works.
    await saveDraftRules(host, { ...DEFAULT_DRAFT_RULES, autoDraftEnabled: false });
    const realSession = fakeSummary({ id: "local/claude/019c8e99-1111-4444-8888-000000000002", title: "修复 musl 交叉编译" });
    raw.sessions.push(realSession);
    raw.records.set(realSession.id, [
      ...run("cargo build --target x86_64-unknown-linux-musl", 1, "linker x86_64-linux-musl-gcc not found"),
      ...run("cargo build --target x86_64-unknown-linux-musl --release", 0, "Finished"),
    ]);

    expect(await drafter.draftFromSession(realSession)).toBeUndefined();
    expect(modelCalls).toBe(0);
    const manual = await drafter.draftFromSession(realSession, { force: true });
    expect(manual?.status).toBe("added");
    expect(modelCalls).toBe(1);
  });

  it("pairs parallel tool calls by callId and drops ambiguous legacy calls without callId", () => {
    const interleaved = commandRuns([
      { ...call("cargo test db", 1), callId: "c1" },
      { ...call("cargo test ssh", 2), callId: "c2" },
      { ...result("ssh failed", 1, 3), callId: "c2" },
      { ...result("db passed", 0, 4), callId: "c1" },
    ]);
    expect(interleaved).toEqual([
      expect.objectContaining({ command: "cargo test ssh", ok: false, output: "ssh failed" }),
      expect.objectContaining({ command: "cargo test db", ok: true, output: "db passed" }),
    ]);

    const ambiguousLegacy = commandRuns([
      call("cmd-a", 1),
      call("cmd-b", 2),
      result("out-1", 1, 3),
      result("out-2", 0, 4),
    ]);
    expect(ambiguousLegacy).toEqual([]);
  });

  it("preserves needs_draft backlog while autoDraftEnabled is false and drains when re-enabled", async () => {
    host = await createFakeHost();
    const raw = createFakeRaw();
    const pendingSession = fakeSummary({
      id: "local/claude/019c8e99-2222-4444-8888-000000000010",
      title: "修复 musl 链接错误",
    });
    raw.sessions.push(pendingSession);
    raw.records.set(pendingSession.id, [
      ...run("cargo build --target x86_64-unknown-linux-musl", 1, "linker not found"),
      ...run("cargo build --target x86_64-unknown-linux-musl --release", 0, "Finished"),
    ]);
    const queued = [pendingSession];
    raw.listSessionsNeedingDraft = async () => [...queued];
    raw.markDraftHandled = async (sessionId) => {
      raw.handledDrafts.push(sessionId);
      const idx = queued.findIndex((item) => item.id === sessionId);
      if (idx >= 0) queued.splice(idx, 1);
    };
    host.modelAnswers.push(JSON.stringify({ title: "musl 链接修复", problem: "p", steps: ["s"], tags: ["rust"] }));

    await saveDraftRules(host, { ...DEFAULT_DRAFT_RULES, autoDraftEnabled: false });
    const worker = createKnowledgeWorker(host, raw);
    try {
      raw.emitEnded(pendingSession);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(raw.handledDrafts).toEqual([]);
      expect(host.modelCalls).toHaveLength(0);

      await worker.handlePanelRequest("draftRules.set", { ...DEFAULT_DRAFT_RULES, autoDraftEnabled: true });
      await vi.waitFor(() => {
        expect(queued).toEqual([]);
        expect(raw.handledDrafts).toContain(pendingSession.id);
        expect(host?.modelCalls).toHaveLength(1);
      });
    } finally {
      await worker.dispose();
    }
  });

  it("applies explicit user redactAlways rules to session sources when approving into Git", async () => {
    host = await createFakeHost();
    const raw = createFakeRaw();
    const redact = createRedactor({ key: "test-key", always: ["secret-host"] });
    raw.redact = async (text) => redact(text);
    const repo = new KnowledgeRepo(join(host.dataDirPath, "knowledge"), async () => "");
    const pending = new PendingStore(join(host.dataDirPath, "pending"));
    const service = new KnowledgeService(host, raw, repo, pending);

    const session = fakeSummary({
      id: "secret-host/claude/019c8e99-3333-4444-8888-000000000011",
      hostId: "secret-host",
    });
    raw.sessions.push(session);

    const proposed = await service.propose({
      kind: "experience",
      action: "create",
      title: "Explicit redaction check",
      body: "body",
      tags: ["security"],
      hosts: ["local"],
      sources: [session.id],
      origin: "mcp",
    });
    expect(proposed.status).toBe("added");
    if (proposed.status !== "added") return;
    // Pending keeps raw session ID for local review lookup.
    expect(proposed.item.sources).toEqual([session.id]);

    const approved = await service.approve(proposed.item.id);
    expect(approved.entry.sources[0]).not.toContain("secret-host");
    expect(approved.entry.sources[0]).toContain("[已脱敏:");
  });
});
