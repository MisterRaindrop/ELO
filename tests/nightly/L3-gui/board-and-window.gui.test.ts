import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { HostStore } from "../../../src/main/hosts/host-store";
import { SidebarProjectStore } from "../../../src/main/sessions/SidebarProjectStore";
import { WorktreeSidebarStore } from "../../../src/main/worktrees/worktree-sidebar-store";
import { ipcChannels, type AppSnapshot, type SidebarProjectsState } from "../../../src/shared/contracts";
import { branchFromTask } from "../../../src/shared/worktrees";
import type { ActionStep } from "../../harness/app-driver";
import { ElectronPlaywrightDriver } from "../../harness/drivers/electron-playwright";
import { assertFirstScreen, assertHealthy, assertTaskPersisted, assertViewportControls, hostMoshiStamp, invokeMoshi, readProfileJson } from "../../harness/oracle";

const exec = promisify(execFile);
const boardButton = 'button.sidebar-nav-item:has-text("工作区看板")';
const board = 'section.workspace-board-sheet[aria-label="工作区板"]';
const closeBoard = `${board} button[aria-label="收起工作区板"]`;
const lane = (status: string) => `${board} [data-workspace-status-drop-target][data-workspace-status="${status}"]`;
const laneAdd = (status: string) => `${lane(status)} button.wb-lane__add-btn`;
const click = (selector: string): ActionStep => ({ type: "click", target: { selector } });

async function prepareLocalRepo(root: string, env: Record<string, string>): Promise<void> {
  const path = join(root, "workspaces", "board-fixture");
  await mkdir(path, { recursive: true });
  await exec("git", ["init", "-b", "main"], { cwd: path, env });
  await exec("git", ["-c", "user.name=GUI Test", "-c", "user.email=gui@example.invalid", "commit", "--allow-empty", "-m", "Fixture"], { cwd: path, env });
  const dataDirectory = join(root, "userData");
  const hostId = "gui-local";
  const now = new Date().toISOString();
  await new HostStore(join(dataDirectory, "hosts.json")).save({
    id: hostId, address: "127.0.0.1", sshPort: 22, username: userInfo().username,
    displayName: "GUI Test Local", authKind: "ssh-agent", preferredTransport: "ssh",
    sessionKeeper: "daemon", autoConnect: true, createdAt: now, updatedAt: now,
  });
  await new SidebarProjectStore({ dataDirectory }).save({
    expanded: [`host:${hostId}`], directories: [{ hostId, path }],
  });
  await new WorktreeSidebarStore({ dataDirectory }).save({
    workspaceBoardKeys: [`${hostId}\u0000${path}`],
  });
}

async function withProfiles(
  run: (create: (options?: { repo?: boolean }) => ElectronPlaywrightDriver) => Promise<void>,
): Promise<void> {
  const stamp = await hostMoshiStamp();
  const drivers: ElectronPlaywrightDriver[] = [];
  let failed = false;
  try {
    await run(({ repo } = {}) => {
      const driver = new ElectronPlaywrightDriver({
        readySelector: boardButton,
        prepareProfile: async (root, env) => {
          const userData = join(root, "userData");
          await mkdir(userData, { recursive: true });
          await writeFile(join(userData, "language.json"), JSON.stringify({ language: "zh-CN" }));
          if (repo) await prepareLocalRepo(root, env);
        },
        ...(repo ? { dialogPath: "workspaces/board-fixture" } : {}),
      });
      drivers.push(driver);
      return driver;
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const results = await Promise.allSettled(drivers.map((driver) => driver.stop({ failure: failed })));
    expect(await hostMoshiStamp(), "The host's real ~/.moshi directory changed").toEqual(stamp);
    const problems = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (problems.length) {
      if (!failed) throw new AggregateError(problems, "Electron test cleanup failed");
      console.error("Electron test cleanup failed", problems);
    }
  }
}

async function waitForSnapshot(driver: ElectronPlaywrightDriver): Promise<void> {
  const pid = driver.getApplication().process().pid;
  await expect.poll(() => driver.getRuntimeEvents().some((event) => event.pid === pid && event.event === "snapshot-ready"), {
    timeout: 15_000,
  }).toBe(true);
}

async function assertBootPaths(driver: ElectronPlaywrightDriver): Promise<void> {
  const paths = await driver.getApplication().evaluate(({ app, BrowserWindow }) => {
    const rendererPid = BrowserWindow.getAllWindows()[0].webContents.getOSProcessId();
    return {
      appName: app.name,
      home: app.getPath("home"),
      userData: app.getPath("userData"),
      sessionData: app.getPath("sessionData"),
      tmuxTmp: process.env.TMUX_TMPDIR,
      sandboxed: app.getAppMetrics().find(({ pid }) => pid === rendererPid)?.sandboxed,
    };
  });
  const root = driver.getIsolationRoot();
  expect(paths).toMatchObject({
    appName: expect.stringMatching(/^ELO Test [a-f0-9]{12}$/u),
    home: join(root, "home"),
    userData: join(root, "userData"),
    sessionData: join(root, "sessionData"),
    tmuxTmp: join(root, "tmp"),
  });
  if (process.platform === "darwin") expect(paths.sandboxed).toBe(true);
  expect(await driver.getPage().evaluate(() => {
    const globals = globalThis as { require?: unknown; process?: unknown };
    return [typeof globals.require, typeof globals.process];
  })).toEqual(["undefined", "undefined"]);
}

describe("Moshi Hub Electron GUI", () => {
  it("creates a named worktree by clicking the board, drags it across lanes, and reloads both stores after restart", async () => {
    await withProfiles(async (create) => {
      const driver = create({ repo: true });
      await driver.launch();
      await waitForSnapshot(driver);
      await assertFirstScreen(driver.getPage(), boardButton);
      await assertBootPaths(driver);
      const metrics = await driver.measureMetrics();
      expect(metrics.timeToInteractiveMs).toBeGreaterThan(0);
      expect(metrics.processTreeRssMB).toBeGreaterThan(0);
      expect(metrics.processCount).toBeGreaterThan(1);
      console.info("Electron cold start", metrics);
      expect(await invokeMoshi<string>(driver.getPage(), ipcChannels.localDirectoryPick))
        .toBe(join(driver.getIsolationRoot(), "workspaces", "board-fixture"));

      const title = "gui-board-card";
      const branch = branchFromTask(title)!;
      const card = `[data-workspace-board-card-id]:has(button.wb-card__trigger[aria-label="${branch}"])`;
      const trigger = `${card} button.wb-card__trigger`;
      const taskName = 'input[placeholder="比如：修复登录"]';
      // The initial checkout must be recognized as a Git worktree so the lane's
      // add action passes the actual repository to the new-session form.
      await driver.executeAction(click(boardButton));
      await driver.executeAction({
        type: "waitVisible",
        selector: `${board} button.wb-card__trigger[aria-label="board-fixture"]`,
      });
      await driver.executeAction(click(laneAdd("in-progress")));
      await driver.executeAction({
        type: "waitVisible",
        selector: '.new-session [data-ns-menu="checkout"] button:has-text("新 worktree")',
      });
      await driver.executeAction(click('.new-session [data-ns-menu="checkout"] button'));
      await driver.executeAction(click('.new-session button[aria-label^="新分支: "]'));
      await driver.executeAction({ type: "fill", selector: taskName, value: title });
      await driver.executeAction({ type: "press", selector: taskName, key: "Enter" });
      await driver.executeAction(click('.new-session button[aria-label="Agent、模型与思考深度"]'));
      await driver.executeAction({
        type: "click",
        target: { selector: '.new-session [role="menuitemradio"]', text: "终端" },
      });
      await driver.executeAction(click('.new-session button.fast-composer-card__send[aria-label="开始任务"]'));
      await driver.executeAction({ type: "waitVisible", selector: `.workspace-breadcrumb__branch:has-text("${branch}")` });
      await driver.executeAction({ type: "waitVisible", selector: "button.flat-project-row--active" });
      await driver.executeAction(click(boardButton));
      await driver.executeAction({ type: "waitVisible", selector: `${lane("in-progress")} ${trigger}` });
      const key = await driver.getPage().locator(`${board} ${card}`).getAttribute("data-workspace-board-card-id");
      expect(key).toBeTruthy();

      await driver.executeAction({
        type: "drag",
        from: { selector: `${lane("in-progress")} ${trigger}` },
        to: { selector: `${lane("todo")} [data-workspace-board-lane-scroll]` },
      });
      await driver.executeAction({ type: "waitVisible", selector: `${lane("todo")} ${trigger}` });
      expect(await driver.getPage().locator(`${lane("in-progress")} ${card}`).count()).toBe(0);
      const persistedBoard = async () => (await readProfileJson<SidebarProjectsState>(driver, "worktree-sidebar-state.json"))?.worktreeStatuses?.[key!];
      await expect.poll(persistedBoard).toBe("todo");

      // The current desktop board edits worktree status. TaskStore has its own
      // stage model exposed through the production preload and main IPC.
      const created = await invokeMoshi<AppSnapshot>(driver.getPage(), ipcChannels.taskCreate, { title });
      const task = created.tasks.find((task) => task.title === title)!;
      expect(task?.stage).toBe("plan");
      await assertTaskPersisted(driver, { id: task.id, title, stage: "plan" });
      const moved = await invokeMoshi<AppSnapshot>(driver.getPage(), ipcChannels.taskMove, { taskId: task.id, stage: "develop" });
      const expectedTask = { id: task.id, title, stage: "develop" };
      expect(moved.tasks).toEqual(expect.arrayContaining([expect.objectContaining(expectedTask)]));
      await assertTaskPersisted(driver, expectedTask);
      assertHealthy(driver);

      const originalRoot = driver.getIsolationRoot();
      const originalPid = driver.getApplication().process().pid;
      await driver.executeAction({ type: "restart" });
      expect(driver.getIsolationRoot()).toBe(originalRoot);
      expect(driver.getApplication().process().pid).not.toBe(originalPid);
      await waitForSnapshot(driver);
      const reloaded = await assertFirstScreen(driver.getPage(), boardButton);
      expect(reloaded.tasks).toEqual(expect.arrayContaining([expect.objectContaining(expectedTask)]));
      await assertTaskPersisted(driver, expectedTask);
      await driver.executeAction(click(boardButton));
      await driver.executeAction({ type: "waitVisible", selector: `${lane("todo")} ${trigger}` });
      expect(await driver.getPage().locator(`${lane("todo")} ${card}`).getAttribute("data-workspace-board-card-id")).toBe(key);
      expect(await persistedBoard()).toBe("todo");
      assertHealthy(driver);
    });
  });

  it("keeps the core controls interactive at the native 820 × 600 minimum", async () => {
    await withProfiles(async (create) => {
      const driver = create();
      await driver.launch();
      await waitForSnapshot(driver);
      await driver.executeAction({ type: "resize", width: 820, height: 600 });
      await expect.poll(() => driver.getApplication().evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        return { size: window.getSize(), minimum: window.getMinimumSize() };
      })).toEqual({ size: [820, 600], minimum: [820, 600] });
      await assertFirstScreen(driver.getPage(), boardButton);
      await driver.executeAction(click(boardButton));
      await assertViewportControls(driver.getPage(), [laneAdd("todo"), closeBoard, `${board} input[aria-label="搜索工作区"]`]);
      await driver.executeAction(click(closeBoard));
      await driver.getPage().locator(board).waitFor({ state: "hidden" });
      assertHealthy(driver);
    });
  });

  it("rejects a duplicate while another profile runs with separate data and a separate lock", async () => {
    await withProfiles(async (create) => {
      const first = create();
      const second = create();
      const launches = await Promise.allSettled([first.launch(), second.launch()]);
      const failedLaunch = launches.find((result) => result.status === "rejected");
      if (failedLaunch) throw failedLaunch.reason;
      await Promise.all([waitForSnapshot(first), waitForSnapshot(second)]);
      expect(first.getIsolationRoot()).not.toBe(second.getIsolationRoot());
      await Promise.all([assertBootPaths(first), assertBootPaths(second)]);
      const primaryPid = first.getApplication().process().pid;
      const duplicate = await first.launchDuplicate();
      expect(duplicate).toMatchObject({ code: 0, signal: null });
      expect(first.getRuntimeEvents()).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "lock-acquired", pid: primaryPid }),
        expect.objectContaining({ event: "lock-rejected", pid: duplicate.pid }),
      ]));
      expect(first.getRuntimeEvents().some((event) => event.event === "window-created" && event.pid === duplicate.pid)).toBe(false);

      const title = "First profile only";
      const snapshot = await invokeMoshi<AppSnapshot>(first.getPage(), ipcChannels.taskCreate, { title });
      const task = snapshot.tasks.find((task) => task.title === title)!;
      await assertTaskPersisted(first, { id: task.id, title, stage: "plan" });
      const other = await assertFirstScreen(second.getPage(), boardButton);
      expect(other.tasks).toEqual([]);
      expect(await readProfileJson(second, "tasks.json")).toBeUndefined();
      await first.executeAction(click(boardButton));
      await first.executeAction({ type: "waitVisible", selector: lane("todo") });
      assertHealthy(first);
      assertHealthy(second);
    });
  });
});
