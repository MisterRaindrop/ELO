import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Locator, Page } from "playwright";
import { describe, expect, it } from "vitest";
import { ipcChannels, type AppSnapshot } from "../../../src/shared/contracts";
import { ElectronPlaywrightDriver } from "../../harness/drivers/electron-playwright";
import { assertFirstScreen, assertHealthy, assertViewportControls, hostMoshiStamp, invokeMoshi } from "../../harness/oracle";

const exec = promisify(execFile);
const boardNavButton = 'button.sidebar-nav-item:has-text("工作区看板")';
const newTaskNavButton = 'button.sidebar-nav-item:has-text("新建任务")';
const botNavButton = 'button.sidebar-nav-item:has-text("Bot")';

async function expectText(locator: Locator, expected: string | RegExp, timeout = 10_000): Promise<void> {
  await expect.poll(async () => (await locator.textContent())?.trim() ?? "", { timeout }).toMatch(
    expected instanceof RegExp ? expected : new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"),
  );
}

async function expectContains(locator: Locator, expected: string | RegExp, timeout = 10_000): Promise<void> {
  await expect.poll(async () => (await locator.textContent()) ?? "", { timeout }).toMatch(
    expected instanceof RegExp ? expected : new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
  );
}

async function expectAttr(locator: Locator, name: string, value: string | null, timeout = 10_000): Promise<void> {
  await expect.poll(() => locator.getAttribute(name), { timeout }).toBe(value);
}

async function prepareEmptyGitRepo(root: string, env: Record<string, string>): Promise<void> {
  const repoPath = join(root, "workspaces", "elo-e2e-repo");
  await mkdir(repoPath, { recursive: true });
  await writeFile(join(repoPath, "README.md"), "# ELO E2E Fixture\n", "utf8");
  await exec("git", ["init", "-b", "main"], { cwd: repoPath, env });
  await exec("git", ["add", "README.md"], { cwd: repoPath, env });
  await exec(
    "git",
    ["-c", "user.name=ELO E2E", "-c", "user.email=e2e@example.invalid", "commit", "-m", "Initial fixture"],
    { cwd: repoPath, env },
  );
}

async function waitForSnapshot(driver: ElectronPlaywrightDriver): Promise<void> {
  const pid = driver.getApplication().process().pid;
  await expect.poll(
    () => driver.getRuntimeEvents().some((event) => event.pid === pid && event.event === "snapshot-ready"),
    { timeout: 15_000 },
  ).toBe(true);
}

async function withDriver(
  options: { repoDialog?: boolean },
  run: (driver: ElectronPlaywrightDriver) => Promise<void>,
): Promise<void> {
  const stamp = await hostMoshiStamp();
  const driver = new ElectronPlaywrightDriver({
    readySelector: boardNavButton,
    prepareProfile: async (root, env) => {
      const userData = join(root, "userData");
      await mkdir(userData, { recursive: true });
      await writeFile(join(userData, "language.json"), JSON.stringify({ language: "zh-CN" }));
      if (options.repoDialog) await prepareEmptyGitRepo(root, env);
    },
    ...(options.repoDialog ? { dialogPath: "workspaces/elo-e2e-repo" } : {}),
  });
  let failed = false;
  try {
    await driver.launch();
    await waitForSnapshot(driver);
    await run(driver);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await driver.stop({ failure: failed });
    expect(await hostMoshiStamp(), "The host's real ~/.moshi directory changed").toEqual(stamp);
  }
}

async function waitForCompanionPage(driver: ElectronPlaywrightDriver): Promise<Page> {
  const app = driver.getApplication();
  const existing = app.windows().find((win) => win.url().includes("#voice-companion"));
  if (existing) return existing;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const found = app.windows().find((win) => win.url().includes("#voice-companion"));
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for #voice-companion Electron BrowserWindow");
}

describe("ELO UI Redesign Deep E2E", () => {
  it("boots cleanly into Work NewSessionPage with zero hosts and switches cleanly between Work and Chat modes", async () => {
    await withDriver({}, async (driver) => {
      const page = driver.getPage();
      const snapshot = await assertFirstScreen(page, boardNavButton);
      expect(snapshot.hosts).toEqual([]);

      // Brand header + Work primary navigation items.
      await expectText(page.locator(".sidebar-brand-row__name"), "ELO");
      await assertViewportControls(page, [
        newTaskNavButton,
        'button.sidebar-nav-item:has-text("搜索")',
        boardNavButton,
        botNavButton,
        "button.sidebar-footer__account",
        'button.sidebar-footer__voice-btn[aria-label="语音聊天"]',
        'button.sidebar-footer__quota-btn[aria-label="模型额度与主机健康"]',
      ]);

      // Empty project list shows "暂无项目" without any redundant local folder CTA inside it.
      await expectText(page.locator(".flat-projects__empty"), "暂无项目");
      expect(await page.locator(".flat-projects__empty button").count()).toBe(0);

      // Default landing screen is the redesigned NewSessionPage (never the legacy empty page).
      await page.locator("section.new-session.new-session--composer").waitFor({ state: "visible" });
      await expectContains(page.locator("h1.fast-composer__heading"), "很高兴见到你");
      await expectContains(page.locator('.new-session [data-ns-menu="host"] button'), "此计算机");
      await expectContains(page.locator('.new-session [data-ns-menu="project"] button'), "选择项目");
      // Before choosing a Git directory, the Worktree/Branch picker stays hidden.
      expect(await page.locator('.new-session [data-ns-menu="checkout"]').count()).toBe(0);

      // Sidebar footer shows default local profile name & dynamic quota ring attribute.
      await expectText(page.locator(".sidebar-footer__name"), "本地用户");
      const ringCount = await page.locator(".sidebar-footer__quota-ring").getAttribute("data-quota-ring-count");
      expect(["0", "1", "2", "3"]).toContain(ringCount);

      // Switch to Chat mode via top segmented pill.
      const chatTab = page.locator('button[role="tab"][aria-label="Chat"]');
      await chatTab.click();
      await expectAttr(chatTab, "aria-selected", "true");
      await expectText(page.locator(".sidebar-brand-row__name"), "ELO");
      await assertViewportControls(page, [
        'button.sidebar-nav-item:has-text("新建")',
        'button.sidebar-nav-item:has-text("搜索")',
        'button.sidebar-nav-item:has-text("插件与知识库")',
      ]);
      await page.locator("section.daily-chat").waitFor({ state: "visible" });
      await expectContains(page.locator("section.daily-chat h2.new-session__heading"), "今天想聊些什么");
      await page.locator('section.daily-chat textarea[aria-label="输入消息"]').waitFor({ state: "visible" });

      // Open Plugins & Knowledge view from Chat nav (may lazy-open Plugins settings in a fresh profile), then return cleanly.
      await page.locator('button.sidebar-nav-item:has-text("插件与知识库")').click();
      const settingsOverlay = page.locator("section.settings-screen");
      await settingsOverlay.waitFor({ state: "visible", timeout: 3_000 }).catch(() => undefined);
      if (await settingsOverlay.isVisible().catch(() => false)) {
        await settingsOverlay.getByRole("button", { name: "返回应用" }).click();
        await settingsOverlay.waitFor({ state: "hidden" });
      }
      await page.locator('button.sidebar-nav-item:has-text("新建")').click();
      await page.locator("section.daily-chat").waitFor({ state: "visible" });

      const workTab = page.locator('button[role="tab"][aria-label="Work"]');
      await workTab.click();
      await expectAttr(workTab, "aria-selected", "true");
      await page.locator("section.new-session.new-session--composer").waitFor({ state: "visible" });

      assertHealthy(driver);
    });
  });

  it("completes zero-host project creation, Git detection, real local PTY terminal launch, Floating Chat, Right Surface, and split pane", async () => {
    await withDriver({ repoDialog: true }, async (driver) => {
      const page = driver.getPage();
      await assertFirstScreen(page, boardNavButton);

      // 1. Inspect environment menu: This computer, Cloud submenu (Codex/AGY), SSH Hosts submenu, no "托管主机".
      await page.locator('.new-session [data-ns-menu="host"] button').click();
      const envMenu = page.locator('[role="menu"][aria-label="连接到"]');
      await envMenu.waitFor({ state: "visible" });
      const envText = (await envMenu.textContent()) ?? "";
      expect(envText).toContain("此计算机");
      expect(envText).toContain("云端");
      expect(envText).toContain("SSH 主机");
      expect(envText).not.toContain("托管主机");

      await envMenu.getByRole("menuitem", { name: /云端/u }).click();
      const cloudSub = envMenu.locator('[role="menu"][aria-label="云端"]');
      await cloudSub.waitFor({ state: "visible" });
      await expectContains(cloudSub, "Codex 云端");
      await expectContains(cloudSub, "AGY 云端");

      await envMenu.getByRole("menuitem", { name: /SSH 主机/u }).click();
      const sshSub = envMenu.locator('[role="menu"][aria-label="SSH 主机"]');
      await sshSub.waitFor({ state: "visible" });
      await expectContains(sshSub, "添加新主机");
      // Escape closes one layer at a time.
      await page.keyboard.press("Escape");
      await sshSub.waitFor({ state: "hidden" });
      await page.keyboard.press("Escape");
      await envMenu.waitFor({ state: "hidden" });

      // 2. Open Project menu -> New Project modal -> pick real local Git repo (auto-registers local host!).
      await page.locator('.new-session [data-ns-menu="project"] button').click();
      const projectMenu = page.locator('[role="menu"][aria-label="项目"]');
      await projectMenu.waitFor({ state: "visible" });
      await projectMenu.getByRole("menuitem", { name: "新建项目" }).click();

      const createModal = page.locator('[role="dialog"][aria-label="创建项目"]');
      await createModal.waitFor({ state: "visible" });
      await expectAttr(createModal.getByRole("tab", { name: "此计算机" }), "aria-selected", "true");
      await createModal.getByRole("button", { name: "添加文件夹" }).click();
      await createModal.waitFor({ state: "hidden" });

      // Project is selected AND Git branch "main" is automatically detected!
      await expectContains(page.locator('.new-session [data-ns-menu="project"] button'), "elo-e2e-repo");
      const checkoutTrigger = page.locator('.new-session [data-ns-menu="checkout"] button');
      await checkoutTrigger.waitFor({ state: "visible", timeout: 15_000 });
      await expectContains(checkoutTrigger, /main|新 worktree/u, 15_000);

      // Ensure we launch directly in current checkout on "main" using Terminal (shell) with a verification command.
      await checkoutTrigger.click();
      const checkoutPopover = page.locator('[role="menu"][aria-label="Worktree 策略"]');
      await checkoutPopover.waitFor({ state: "visible" });
      await checkoutPopover.getByRole("menuitemradio", { name: /当前目录/u }).click();
      await expectContains(checkoutTrigger, "main");

      // Select Terminal ("终端") in Agent menu.
      await page.locator('.new-session button[aria-label="Agent、模型与思考深度"]').click();
      await page.locator(".new-session").getByRole("menuitemradio", { name: /^终端/u }).click();

      // Provide a real shell verification command that writes a proof file inside the repo and launch the session!
      const promptInput = page.locator("textarea.fast-composer-card__input");
      await promptInput.fill('printf "ELO_E2E_PTY_OK_%s\\n" "$(git branch --show-current)" > .elo-e2e-pty-proof');
      await page.locator('button.fast-composer-card__send[aria-label="开始任务"]').click();

      // Verify real terminal session launches, sidebar updates, and WorkspaceTitlebar breadcrumb reflects repo + branch.
      await page.locator("button.flat-project-row--active").waitFor({ state: "visible", timeout: 20_000 });
      await expectText(page.locator(".workspace-breadcrumb__repo"), "elo-e2e-repo", 15_000);
      await expectContains(page.locator(".workspace-breadcrumb__branch"), "main", 15_000);

      // Confirm real daemon session exists in snapshot, xterm mounts, AND the real shell executed our command in the repo.
      await expect.poll(async () => {
        const snap = await invokeMoshi<AppSnapshot>(page, ipcChannels.snapshotGet);
        return snap.hosts.flatMap((host) => host.sessions).length;
      }, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      await page.locator(".xterm").first().waitFor({ state: "visible", timeout: 15_000 });
      await expect.poll(
        () => readFile(join(driver.getIsolationRoot(), "workspaces", "elo-e2e-repo", ".elo-e2e-pty-proof"), "utf8").catch(() => ""),
        { timeout: 15_000 },
      ).toBe("ELO_E2E_PTY_OK_main\n");

      // 3. Toggle Floating Chat from WorkspaceTitlebar More menu and verify context + close.
      const moreBtn = page.locator('button.workspace__titlebar-button[aria-label="更多操作"]');
      await moreBtn.click();
      await page.locator('.workspace__titlebar-menu [role="menuitemcheckbox"]', { hasText: "浮动 Chat 窗口" }).click();
      const floatingChat = page.locator('.floating-chat[role="dialog"][aria-label="Chat"]');
      await floatingChat.waitFor({ state: "visible" });
      await expectContains(floatingChat, "elo-e2e-repo");
      await floatingChat.locator('button[aria-label^="关闭"]').click();
      await floatingChat.waitFor({ state: "hidden" });

      // 4. Toggle Right Surface Panel outward open & closed cleanly (strictly 2 top-right icons).
      const surfaceBtn = page.locator('button.workspace__titlebar-button[aria-label="右侧 Surface 工作台"]');
      await surfaceBtn.click();
      const surfacePanel = page.locator(".right-surface-panel");
      await surfacePanel.waitFor({ state: "visible" });
      expect(await surfacePanel.locator(".right-surface-actions button").count()).toBe(2);
      const panelCollapseBtn = surfacePanel.locator('button[aria-label="右侧 Surface 工作台"]');
      await expectAttr(panelCollapseBtn, "aria-pressed", "true");
      await panelCollapseBtn.click();
      await surfacePanel.waitFor({ state: "hidden" });
      await expectAttr(surfaceBtn, "aria-pressed", "false");

      // 5. Split terminal pane right from the More menu (creates a 2nd live terminal pane cleanly).
      await moreBtn.click();
      const splitBtn = page.locator('[data-testid="titlebar-split-right"]');
      await expect.poll(() => splitBtn.isEnabled()).toBe(true);
      await splitBtn.click();
      await expect.poll(() => page.locator(".xterm").count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);

      assertHealthy(driver);
    });
  });

  it("renders stacked Autopilot (top, collapsed by default) and Bot (bottom, 3 icons only) subview and opens Autopilot dialog", async () => {
    await withDriver({}, async (driver) => {
      const page = driver.getPage();
      await assertFirstScreen(page, boardNavButton);

      await page.locator(botNavButton).click();
      const subview = page.locator(".sidebar-bots-subview");
      await subview.waitFor({ state: "visible" });

      const autopilotSection = subview.locator(".sidebar-bots-subview__section--autopilot");
      const botSection = subview.locator(".sidebar-bots-subview__section--bot");
      await autopilotSection.waitFor({ state: "visible" });
      await botSection.waitFor({ state: "visible" });

      // 1. Autopilot is physically above Bot.
      const [autoBox, botBox] = await Promise.all([autopilotSection.boundingBox(), botSection.boundingBox()]);
      expect(autoBox).toBeTruthy();
      expect(botBox).toBeTruthy();
      expect(autoBox!.y).toBeLessThan(botBox!.y);

      // 2. Autopilot is collapsed by default, with only 1 "+" action button.
      const autopilotToggle = autopilotSection.locator("button.sidebar-bots-subview__title");
      await expectAttr(autopilotToggle, "aria-expanded", "false");
      expect(await autopilotSection.locator(".sidebar-section__autopilot").count()).toBe(0);
      expect(await autopilotSection.locator(".sidebar-bots-subview__actions button").count()).toBe(1);

      // 3. Bot header has NO "管理" link and NO "+" create menu button — only the 3 icons (search, filter, compose).
      expect((await botSection.textContent()) ?? "").not.toContain("管理");
      await expect.poll(() => botSection.locator(".sidebar-bots-subview__actions button").count(), { timeout: 10_000 }).toBe(3);

      // 4. Clicking Autopilot title expands it and shows empty state.
      await autopilotToggle.click();
      await expectAttr(autopilotToggle, "aria-expanded", "true");
      await expectText(autopilotSection.locator(".sidebar-autopilot-empty"), "还没有自治任务");

      // 5. Clicking Autopilot "+" opens the task creation dialog cleanly.
      await autopilotSection.locator('button[aria-label="新建 Autopilot 任务"]').click();
      const autopilotDialog = page.locator('[role="dialog"]').first();
      await autopilotDialog.waitFor({ state: "visible", timeout: 10_000 });
      await page.keyboard.press("Escape");

      // 6. Returning to workspace restores project view.
      await subview.locator('button.sidebar-nav-item:has-text("← 返回工作区")').click();
      await page.locator(".flat-projects__empty").waitFor({ state: "visible" });

      assertHealthy(driver);
    });
  });

  it("supports AccountMenu, Profile Settings customization, SettingsWindow navigation, Quota popover, and restart persistence", async () => {
    await withDriver({}, async (driver) => {
      const page = driver.getPage();
      await assertFirstScreen(page, boardNavButton);

      // 1. Open AccountMenuPopover and verify key entries.
      await page.locator("button.sidebar-footer__account").click();
      const accountMenu = page.locator('.account-popover[role="menu"]');
      await accountMenu.waitFor({ state: "visible" });
      await accountMenu.getByRole("menuitem", { name: "浮动 Chat 窗口" }).waitFor({ state: "visible" });
      await accountMenu.getByRole("menuitem", { name: "桌面悬浮语音球" }).waitFor({ state: "visible" });
      await accountMenu.getByRole("menuitem", { name: "个人资料与账户" }).waitFor({ state: "visible" });
      await accountMenu.getByRole("menuitem", { name: "设置" }).waitFor({ state: "visible" });

      // 2. Open Profile Settings, update display name & avatar color, return to app.
      await accountMenu.getByRole("menuitem", { name: "个人资料与账户" }).click();
      const settingsScreen = page.locator("section.settings-screen");
      await settingsScreen.waitFor({ state: "visible", timeout: 10_000 });
      const nameInput = settingsScreen.locator("input.profile-settings__input");
      await nameInput.waitFor({ state: "visible" });
      await nameInput.fill("测试工程师");
      await settingsScreen.locator('.profile-settings__swatches [role="radio"]').nth(2).click();
      await expectText(settingsScreen.locator(".profile-settings__name"), "测试工程师");

      // 3. Smoke-navigate several SettingsWindow pages to ensure zero crashes or ErrorBoundary hits.
      for (const label of ["外观", "终端", "SSH 主机", "快捷键"]) {
        const navBtn = settingsScreen.locator("nav button", { hasText: label }).first();
        if (await navBtn.count()) {
          await navBtn.click();
          expect(await settingsScreen.locator(".settings-page-error").count()).toBe(0);
        }
      }

      // Close SettingsWindow back to main app and confirm SidebarFooter updated immediately.
      await settingsScreen.getByRole("button", { name: "返回应用" }).click();
      await settingsScreen.waitFor({ state: "hidden" });
      await expectText(page.locator(".sidebar-footer__name"), "测试工程师");

      // 4. Open Quota popover and verify viewport containment, then close.
      const quotaBtn = page.locator("button.sidebar-footer__quota-btn");
      await quotaBtn.click();
      const quotaDialogId = await quotaBtn.getAttribute("aria-controls");
      expect(quotaDialogId).toBeTruthy();
      const quotaDialog = page.locator(`#${quotaDialogId!}`);
      await quotaDialog.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await quotaDialog.waitFor({ state: "hidden" });

      assertHealthy(driver);

      // 5. Full Electron restart: verify custom profile name persists cleanly!
      await driver.executeAction({ type: "restart" });
      await waitForSnapshot(driver);
      const restartedPage = driver.getPage();
      await assertFirstScreen(restartedPage, boardNavButton);
      await expectText(restartedPage.locator(".sidebar-footer__name"), "测试工程师");
      assertHealthy(driver);
    });
  });

  it("opens real floating Voice Companion window, enforces Gemini/Codex separation, collapses to 84x84 orb, drags via pointer moveBy, and expands cleanly", async () => {
    await withDriver({}, async (driver) => {
      const page = driver.getPage();
      await assertFirstScreen(page, boardNavButton);

      // 1. Open floating Voice Companion via SidebarFooter voice button.
      const voiceBtn = page.locator('button.sidebar-footer__voice-btn[aria-label="语音聊天"]');
      await voiceBtn.click();
      const companionPage = await waitForCompanionPage(driver);
      companionPage.setDefaultTimeout(12_000);
      await companionPage.locator(".voice-companion__panel").waitFor({ state: "visible", timeout: 15_000 });

      // 2. Verify cleaned-up companion layout & composer controls.
      await expectText(companionPage.locator(".voice-companion__title"), "ELO 语音助手");
      // Titlebar must NOT contain the old permission dropdown.
      expect(await companionPage.locator(".voice-companion__titlebar select").count()).toBe(0);
      // Subheader is concise "语音对话", with NO "全局跨会话 · 全部工作区" row.
      await expectText(companionPage.locator(".local-voice-sidebar__header > span"), "语音对话");
      expect(await companionPage.locator(".local-voice-call__title").count()).toBe(0);
      expect((await companionPage.locator(".local-voice-call").textContent()) ?? "").not.toContain("全局跨会话");
      // Empty state shows only the icon (no verbose helper copy).
      const emptyState = companionPage.locator(".local-voice-empty--icon-only");
      await emptyState.waitFor({ state: "visible" });
      expect((await emptyState.textContent())?.trim()).toBe("");

      // Bottom composer has the 4 simplified permissions defaulting to "自动" ("auto-low-risk") + Gemini Live engine.
      const permSelect = companionPage.locator('select[aria-label="跨会话权限模式"]');
      await expect.poll(() => permSelect.inputValue()).toBe("auto-low-risk");
      const permLabels = await permSelect.locator("option").allTextContents();
      expect(permLabels).toEqual(["默认", "只读", "自动", "完全访问"]);

      const engineSelect = companionPage.locator('select[aria-label="语音引擎"]');
      await expect.poll(() => engineSelect.inputValue()).toBe("gemini-live");

      // 3. Verify strict Gemini Live vs Codex separation inside Voice Settings.
      await companionPage.locator('button[data-voice-settings-toggle="true"]').click();
      const settingsPanel = companionPage.locator("section.local-voice-settings");
      await settingsPanel.waitFor({ state: "visible" });
      const callEngineSelect = settingsPanel.locator('select[aria-label="通话引擎"]');
      await expect.poll(() => callEngineSelect.inputValue()).toBe("gemini-live");
      const geminiSettingsText = (await settingsPanel.textContent()) ?? "";
      expect(geminiSettingsText).toContain("Gemini Live");
      expect(geminiSettingsText).not.toContain("Codex 音色");
      expect(geminiSettingsText).not.toContain("对话后端");

      // Switch to Codex: unified settings card without duplicate "对话后端" card.
      await callEngineSelect.selectOption("subscription");
      await expectContains(settingsPanel, "Codex 音色");
      await expectContains(settingsPanel, "Codex 模型");
      expect((await settingsPanel.textContent()) ?? "").not.toContain("对话后端");
      // Return to live view (without saving draft so Gemini Live stays active).
      await companionPage.locator('button[data-voice-settings-toggle="true"]').click();
      await companionPage.locator(".local-voice-live").waitFor({ state: "visible" });

      // 4. Minimize to floating orb (84x84, panel hidden, orb visible, non-resizable).
      const winHandle = await driver.getApplication().browserWindow(companionPage);
      try {
        await companionPage.locator('button[aria-label="最小化为悬浮图标"]').click();
        await companionPage.locator("button.voice-companion__orb").waitFor({ state: "visible", timeout: 10_000 });
        await companionPage.locator(".voice-companion__panel").waitFor({ state: "hidden", timeout: 10_000 });
        await expect.poll(
          () => winHandle.evaluate((win) => ({ bounds: win.getBounds(), resizable: win.isResizable() })),
          { timeout: 10_000 },
        ).toMatchObject({ bounds: { width: 84, height: 84 }, resizable: false });

        // 5. Drag floating orb via pointer events (moveBy) and assert REAL BrowserWindow bounds move without expanding!
        const beforeBounds = await winHandle.evaluate((win) => win.getBounds());
        await companionPage.evaluate(() => {
          const orb = document.querySelector<HTMLButtonElement>("button.voice-companion__orb");
          if (!orb) throw new Error("Floating orb not found");
          const fire = (type: string, screenX: number, screenY: number) => {
            const ev = new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              button: 0,
              pointerId: 1,
              screenX,
              screenY,
            });
            orb.dispatchEvent(ev);
          };
          fire("pointerdown", 600, 600);
          fire("pointermove", 540, 550);
          fire("pointermove", 480, 500);
          fire("pointerup", 480, 500);
          orb.click(); // Post-drag click must be suppressed so orb stays collapsed.
        });

        await expect.poll(
          () => winHandle.evaluate((win) => win.getBounds()),
          { timeout: 5_000 },
        ).toMatchObject({
          x: beforeBounds.x - 120,
          y: beforeBounds.y - 100,
          width: 84,
          height: 84,
        });
        expect(await companionPage.locator("button.voice-companion__orb").isVisible()).toBe(true);
        expect(await companionPage.locator(".voice-companion__panel").isHidden()).toBe(true);

        // 6. Plain click on orb expands back cleanly to full panel geometry.
        await companionPage.locator("button.voice-companion__orb").click();
        await companionPage.locator(".voice-companion__panel").waitFor({ state: "visible", timeout: 10_000 });
        await expect.poll(
          () => winHandle.evaluate((win) => {
            const b = win.getBounds();
            return { widthOk: b.width >= 340, heightOk: b.height >= 420, resizable: win.isResizable() };
          }),
          { timeout: 10_000 },
        ).toEqual({ widthOk: true, heightOk: true, resizable: true });

        // 7. Hide companion window cleanly.
        await companionPage.locator('button[aria-label="隐藏悬浮窗"]').click();
        await expect.poll(() => winHandle.evaluate((win) => win.isVisible()), { timeout: 10_000 }).toBe(false);
      } finally {
        await winHandle.dispose();
      }

      assertHealthy(driver);
    });
  });
});
