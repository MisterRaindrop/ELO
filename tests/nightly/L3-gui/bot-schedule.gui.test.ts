import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { BotRepository } from "../../../src/main/bots/BotRepository";
import { CoreDatabase } from "../../../src/main/core/database";
import { ExecutionStore } from "../../../src/main/executions/ExecutionStore";
import { coreHostId } from "../../../src/shared/execution-contracts";
import { ElectronPlaywrightDriver } from "../../harness/drivers/electron-playwright";
import { assertFirstScreen, assertHealthy, hostMoshiStamp } from "../../harness/oracle";

const exec = promisify(execFile);
const boardButton = 'button.workspace__titlebar-button[aria-label="工作区板"]';

interface SeedIds {
  botId: string;
  conversationId: string;
  pausedChatId: string;
  queuedId: string;
}

function queryCoreDb<T>(root: string, sql: string, ...params: Array<string | number | null>): T[] {
  const db = new DatabaseSync(join(root, "userData", "moshi-core.sqlite"), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

async function prepareBotProfile(root: string, env: Record<string, string>, seeded: Partial<SeedIds>): Promise<void> {
  const repoPath = join(root, "workspaces", "bot-fixture");
  await mkdir(repoPath, { recursive: true });
  await exec("git", ["init", "-b", "main"], { cwd: repoPath, env });
  await exec("git", ["-c", "user.name=GUI Test", "-c", "user.email=gui@example.invalid", "commit", "--allow-empty", "-m", "Fixture"], { cwd: repoPath, env });

  const userData = join(root, "userData");
  await mkdir(userData, { recursive: true });
  await writeFile(join(userData, "language.json"), JSON.stringify({ language: "zh-CN" }));
  const core = new CoreDatabase(join(userData, "moshi-core.sqlite"));
  try {
    const bots = new BotRepository(core);
    const store = new ExecutionStore(core);
    const created = bots.createBot({
      name: "GUI 验收 Bot",
      avatar: "fox",
      avatarKind: "animal",
      responsibility: "验证 Bot 暂停可见性、运行中心控制与定时任务独立会话",
      environment: "本机",
    });
    bots.updateWorkspace(created.conversation.id, undefined, {
      kind: "project",
      hostId: coreHostId,
      path: repoPath,
      isolate: true,
    });
    bots.setConversationOptions(created.conversation.id, { approvalLevel: "auto" });

    // Seed a paused chat execution (previously invisible in the chat UI and un-resumable)
    // and a queued execution waiting behind it in the same workspace session.
    const pausedChat = store.create({
      mode: "chat",
      workflow: "general",
      botId: created.bot.id,
      conversationId: created.conversation.id,
      hostId: coreHostId,
      transport: "native",
      target: "Codex · bot-fixture",
      sessionId: "workspace",
      nativeCwd: repoPath,
      agent: "codex",
      goal: "已暂停的 chat 任务（验收可见性与取消/继续入口）",
    });
    store.transition(pausedChat.id, "running", { startedAt: new Date().toISOString() }, undefined, "queued");
    store.transition(pausedChat.id, "waiting_user", {
      waitingFor: "paused",
      resumeState: "running",
      pendingInstruction: null,
      sentAt: null,
    }, { reason: "gui test paused chat" }, "running");

    const queuedBehind = store.create({
      mode: "supervised",
      workflow: "implementation",
      botId: created.bot.id,
      conversationId: created.conversation.id,
      hostId: coreHostId,
      transport: "native",
      target: "Codex · bot-fixture",
      sessionId: "workspace",
      nativeCwd: repoPath,
      agent: "codex",
      goal: "排在暂停任务后面的队列项（验收运行中心取消按钮）",
    });

    seeded.botId = created.bot.id;
    seeded.conversationId = created.conversation.id;
    seeded.pausedChatId = pausedChat.id;
    seeded.queuedId = queuedBehind.id;
  } finally {
    core.close();
  }
}

async function waitForSnapshot(driver: ElectronPlaywrightDriver): Promise<void> {
  const pid = driver.getApplication().process().pid;
  await expect.poll(() => driver.getRuntimeEvents().some((event) => event.pid === pid && event.event === "snapshot-ready"), {
    timeout: 15_000,
  }).toBe(true);
}

describe("Moshi Hub Bot & Schedule Electron GUI", () => {
  it("shows paused chat executions, exposes Runtime Center resume/cancel, and runs schedules in isolated chat sessions", async () => {
    const stamp = await hostMoshiStamp();
    const seeded: Partial<SeedIds> = {};
    const driver = new ElectronPlaywrightDriver({
      readySelector: boardButton,
      prepareProfile: (root, env) => prepareBotProfile(root, env, seeded),
    });
    let failed = false;
    try {
      await driver.launch();
      await waitForSnapshot(driver);
      await assertFirstScreen(driver.getPage(), boardButton);
      const page = driver.getPage();
      const root = driver.getIsolationRoot();

      // Expand the sidebar Bots section if it starts collapsed, then open our seeded Bot conversation.
      const botsToggle = page.locator("section.sidebar-section--bots button.sidebar-section__toggle");
      await botsToggle.waitFor({ state: "visible", timeout: 15_000 });
      if (await botsToggle.getAttribute("aria-expanded") === "false") {
        await botsToggle.click();
      }
      const botEntry = page.locator(`button[data-conversation-id="${seeded.conversationId!}"]`);
      await botEntry.waitFor({ state: "visible", timeout: 15_000 });
      await botEntry.click();

      // 1. Paused chat execution must be visible in ExecutionStrip with both 继续推进 and 取消.
      const strip = page.locator('.bot-executions[aria-label="推进中的任务"]');
      await strip.waitFor({ state: "visible", timeout: 15_000 });
      const pausedRow = strip.locator(".bot-execution", { hasText: "已暂停的 chat 任务" });
      await pausedRow.waitFor({ state: "visible", timeout: 10_000 });
      await pausedRow.getByRole("button", { name: "继续推进", exact: true }).waitFor({ state: "visible" });
      await pausedRow.getByRole("button", { name: "取消", exact: true }).waitFor({ state: "visible" });

      // 2. Open Runtime Center (⌥⌘R): verify 继续推进 on paused chat row and 取消 on queued row.
      // use-app-shortcuts.ts matches metaKey + altKey + KeyR across all platforms.
      await page.keyboard.press("Alt+Meta+r");
      const runtimeDialog = page.locator('section[role="dialog"][aria-label="运行中心"]');
      await runtimeDialog.waitFor({ state: "visible", timeout: 10_000 });

      const runningPausedRow = runtimeDialog.locator(".bot-runtime-row", { hasText: "已暂停的 chat 任务" });
      await runningPausedRow.waitFor({ state: "visible", timeout: 10_000 });
      await runningPausedRow.getByRole("button", { name: "继续推进", exact: true }).waitFor({ state: "visible" });

      const queuedRow = runtimeDialog.locator(".bot-runtime-row", { hasText: "排在暂停任务后面的队列项" });
      await queuedRow.waitFor({ state: "visible", timeout: 10_000 });
      const cancelQueuedBtn = queuedRow.getByRole("button", { name: "取消", exact: true });
      await cancelQueuedBtn.waitFor({ state: "visible" });

      // Auto-accept window.confirm so we can exercise the real cancel button in Runtime Center & ExecutionStrip.
      await page.evaluate(() => { window.confirm = () => true; });
      await cancelQueuedBtn.click();
      await expect.poll(() =>
        queryCoreDb<{ state: string }>(root, "SELECT state FROM executions WHERE id = ?", seeded.queuedId!)[0]?.state,
      { timeout: 10_000 }).toBe("cancelled");

      // Close Runtime Center and cancel the paused chat execution directly from the chat ExecutionStrip.
      await runtimeDialog.getByRole("button", { name: "关闭", exact: true }).first().click();
      await runtimeDialog.waitFor({ state: "hidden", timeout: 10_000 });
      await pausedRow.getByRole("button", { name: "取消", exact: true }).click();
      await expect.poll(() =>
        queryCoreDb<{ state: string }>(root, "SELECT state FROM executions WHERE id = ?", seeded.pausedChatId!)[0]?.state,
      { timeout: 10_000 }).toBe("cancelled");

      // 3. Open ScheduleDialog via 更多对话操作 → 自动推进, verify default enabled=true, save, and click 立即运行.
      await page.locator('button[aria-label="更多对话操作"]').click();
      await page.getByRole("menuitem", { name: "自动推进" }).click();
      const scheduleDialog = page.locator('section[role="dialog"][aria-label="自动推进"]');
      await scheduleDialog.waitFor({ state: "visible", timeout: 10_000 });

      const enabledCheckbox = scheduleDialog.locator("label", { hasText: "启用" }).locator('input[type="checkbox"]');
      expect(await enabledCheckbox.isChecked()).toBe(true);

      await scheduleDialog.locator('input[placeholder="例如：每天审核新 PR"]').fill("GUI 无人值守测试");
      await scheduleDialog.locator('textarea[placeholder^="告诉 Bot"]').fill("不要修改任何文件，简短回复验收通过。");
      await scheduleDialog.getByRole("button", { name: "保存" }).click();

      await expect.poll(() =>
        queryCoreDb<{ enabled: number }>(root, "SELECT enabled FROM bot_schedules WHERE name = ?", "GUI 无人值守测试")[0]?.enabled,
      { timeout: 10_000 }).toBe(1);

      // Re-open the schedule list and click 立即运行.
      await page.locator('button[aria-label="更多对话操作"]').click();
      await page.getByRole("menuitem", { name: "自动推进" }).click();
      await scheduleDialog.waitFor({ state: "visible", timeout: 10_000 });
      await scheduleDialog.getByRole("button", { name: "立即运行" }).click();

      // Verify the dispatched execution runs in mode="chat" with an isolated schedule-run:* session_id!
      let dispatchedExecution: { id: string; mode: string; session_id: string | null } | undefined;
      await expect.poll(() => {
        const rows = queryCoreDb<{ id: string; mode: string; session_id: string | null }>(
          root,
          "SELECT id, mode, session_id FROM executions WHERE conversation_id = ? AND id NOT IN (?, ?) ORDER BY created_at DESC LIMIT 1",
          seeded.conversationId!,
          seeded.pausedChatId!,
          seeded.queuedId!,
        );
        dispatchedExecution = rows[0];
        return Boolean(dispatchedExecution);
      }, { timeout: 15_000 }).toBe(true);

      expect(dispatchedExecution?.mode).toBe("chat");
      expect(dispatchedExecution?.session_id).toMatch(/^schedule-run:/u);

      const runs = queryCoreDb<{ trigger: string; execution_ids_json: string }>(
        root,
        "SELECT trigger, execution_ids_json FROM bot_schedule_runs ORDER BY created_at DESC LIMIT 1",
      );
      expect(runs[0]?.trigger).toBe("manual");
      expect(JSON.parse(runs[0]?.execution_ids_json ?? "[]")).toContain(dispatchedExecution!.id);

      assertHealthy(driver);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      await driver.stop({ failure: failed });
      expect(await hostMoshiStamp(), "The host's real ~/.moshi directory changed").toEqual(stamp);
    }
  });
});
