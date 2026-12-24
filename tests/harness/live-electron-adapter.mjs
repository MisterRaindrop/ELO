import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { _electron } from "playwright";
import { validateAction } from "../../scripts/autotest/explore-agent.mjs";
import { profileProcesses, reapProfileProcesses, requireElectronExecutable } from "./drivers/electron-runtime.mjs";

const exec = promisify(execFile);
const applicationDirectory = fileURLToPath(new URL("../../", import.meta.url));
const timeout = 12_000;
const fixtureName = "board-fixture";
const fixtureDirectory = `workspaces/${fixtureName}`;
const hostId = "gui-local";

// App.tsx, WorkspaceBoard{,Header,Card}.tsx, NewSessionPage.tsx and NewWorktreeOptions.tsx.
const board = '[data-testid="workspace-board-sheet"], section.workspace-board-sheet';
const form = "section.new-session";
const lane = (status) => `${board} [data-workspace-status-drop-target][data-workspace-status="${status}"]`;
const branchButton = `${form} [data-ns-menu="worktree"] > button`;
const searchClear = '[data-testid="board-search-clear"], section.workspace-board-sheet button.wb-search__clear';
const boardClose = `${board} button[aria-label="收起工作区板"], ${board} button[aria-label="Close workspace board"]`;
const cardSelector = "[data-workspace-board-card-id]";
const cardButton = "button.wb-card__trigger";
const selectors = Object.freeze({
  "app.ready": '[data-testid="titlebar-workspace-board"], button.workspace__titlebar-button[aria-label="工作区板"], button.workspace__titlebar-button[aria-label="Workspace board"]',
  "board.search": '[data-testid="board-search-input"], section.workspace-board-sheet input.wb-search__input',
  "board.filter": `${board} button[aria-label="筛选工作区"], ${board} button[aria-label="Filter workspaces"]`,
  "board.filter-dialog": `${board} .wb-popover--filter[role="dialog"]`,
  "board.lanes": `${board} [data-workspace-board-lane-grid]`,
  "board.source-add": '[data-testid="board-lane-add-in-progress"], section.workspace-board-sheet [data-workspace-status-drop-target][data-workspace-status="in-progress"] button.wb-lane__add-btn',
  "board.destination-lane": `${lane("todo")} [data-workspace-board-lane-scroll]`,
  "worktree.name": `${form} input[placeholder="比如：修复登录"], ${form} input[placeholder="For example: fix the login"]`,
  "worktree.submit": `${form} [data-testid="new-session-submit"]:is([aria-label^="打开终端"], [aria-label^="Open terminal"]), ${form} button.new-session__send:is([aria-label^="打开终端"], [aria-label^="Open terminal"])`,
  "worktree.cancel": `${form} button.new-session__close`,
});

const isolatedPaths = (root) => ({
  HOME: join(root, "home"),
  CFFIXED_USER_HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  TMP: join(root, "tmp"),
  TEMP: join(root, "tmp"),
  TMUX_TMPDIR: join(root, "tmp"),
  XDG_CACHE_HOME: join(root, "home", ".cache"),
  XDG_CONFIG_HOME: join(root, "home", ".config"),
  XDG_DATA_HOME: join(root, "home", ".local", "share"),
  XDG_STATE_HOME: join(root, "home", ".local", "state"),
  XDG_RUNTIME_DIR: join(root, "tmp", "xdg"),
  MOSHI_TEST_PROFILE_DIR: root,
  MOSHI_TEST_MODE: "1",
  MOSHI_TEST_DIALOG_PATH: fixtureDirectory,
});

function isolatedEnvironment(root) {
  const env = {};
  for (const key of ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "USER", "LOGNAME"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env, ...isolatedPaths(root),
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/bash",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

async function prepareFixture(root, env) {
  const repo = join(root, fixtureDirectory);
  const userData = join(root, "userData");
  await Promise.all([repo, userData, env.HOME, env.XDG_RUNTIME_DIR, join(root, "playwright")]
    .map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
  const git = async (...args) => (await exec("git", args, { cwd: repo, env, timeout })).stdout.trim();
  await git("init", "--quiet", "-b", "main", "--template=");
  const tree = await git("write-tree");
  const head = await git("-c", "user.name=GUI Test", "-c", "user.email=gui@example.invalid", "commit-tree", tree, "-m", "Fixture");
  await git("update-ref", "HEAD", head);
  const now = new Date().toISOString();
  const host = {
    id: hostId, address: "127.0.0.1", sshPort: 22, username: userInfo().username,
    displayName: "GUI Test Local", authKind: "ssh-agent", preferredTransport: "ssh",
    sessionKeeper: "daemon", autoConnect: true, createdAt: now, updatedAt: now,
  };
  await Promise.all([
    writeFile(join(userData, "hosts.json"), JSON.stringify({ version: 1, hosts: [host] }), { mode: 0o600 }),
    writeFile(join(userData, "sidebar-projects.json"), JSON.stringify({
      version: 1, expanded: [`host:${hostId}`], directories: [{ hostId, path: repo }],
    }), { mode: 0o600 }),
    writeFile(join(userData, "worktree-sidebar-state.json"), JSON.stringify({
      version: 1, workspaceBoardKeys: [`${hostId}\u0000${repo}`],
    }), { mode: 0o600 }),
  ]);
}

async function poll(check, message, duration = timeout) {
  const deadline = performance.now() + duration;
  do {
    if (await check()) return;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(message);
}

async function readIfPresent(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function bounded(work, message) {
  const controller = new AbortController();
  const deadline = delay(5_000, undefined, { signal: controller.signal }).then(() => { throw new Error(message); });
  return Promise.race([work, deadline]).finally(() => controller.abort());
}

function hitPosition(element, fullyInside) {
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(view.innerWidth, rect.right);
  const bottom = Math.min(view.innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return null;
  if (fullyInside && (left !== rect.left || right !== rect.right || top !== rect.top || bottom !== rect.bottom)) return null;
  for (const fraction of fullyInside ? [0.5] : [0.5, 0.25, 0.75]) {
    const x = left + (right - left) * fraction;
    const y = (top + bottom) / 2;
    if (element.contains(element.ownerDocument.elementFromPoint(x, y))) return { x, y };
  }
  return null;
}

export function createAppDriver() {
  let root, env, app, page, executablePath, scenario, tracePath, fixtureBranch, movedCardId, restartPid, searchText;
  let tracing = false;
  let screenshots = 0;
  let launchAttempted = false;
  let errors = [];

  const locate = (id) => {
    if (id === "board.fixture-card") {
      assert(fixtureBranch, "A worktree must be submitted before its card can be used");
      return page.locator(`${board} ${cardSelector}`).filter({
        has: page.getByRole("button", { name: fixtureBranch, exact: true }),
      }).locator(cardButton);
    }
    if (!Object.hasOwn(selectors, id)) throw new Error(`Unregistered live Electron control: ${id}`);
    return page.locator(selectors[id]);
  };
  const mainCard = () => page.locator(`${board} ${cardButton}`).and(page.getByRole("button", { name: fixtureName, exact: true }));

  async function openBoard() {
    const toggle = locate("app.ready");
    if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
    await locate("board.lanes").waitFor({ state: "visible" });
  }

  async function assertIsolation() {
    // Attest the launched process's paths without accessing the real home or LaunchAgents.
    const state = await app.evaluate(({ app: electronApp }) => ({
      profile: process.env.MOSHI_TEST_PROFILE_DIR,
      mode: process.env.MOSHI_TEST_MODE,
      home: electronApp.getPath("home"),
      envHome: process.env.HOME,
      macHome: process.env.CFFIXED_USER_HOME,
      tmp: electronApp.getPath("temp"),
      envTmp: process.env.TMPDIR,
      tmux: process.env.TMUX_TMPDIR,
      appData: electronApp.getPath("appData"),
      userData: electronApp.getPath("userData"),
      sessionData: electronApp.getPath("sessionData"),
      mockKeychain: electronApp.commandLine.hasSwitch("use-mock-keychain"),
    }));
    assert.deepEqual(state, {
      profile: root, mode: "1", home: env.HOME, envHome: env.HOME, macHome: env.HOME,
      tmp: env.TMPDIR, envTmp: env.TMPDIR, tmux: env.TMUX_TMPDIR, appData: join(root, "appData"),
      userData: join(root, "userData"), sessionData: join(root, "sessionData"), mockKeychain: true,
    }, "Electron did not use the isolated test profile");
  }

  async function launch() {
    launchAttempted = true;
    app = await _electron.launch({
      executablePath,
      args: [applicationDirectory],
      cwd: root, env,
      chromiumSandbox: true,
      artifactsDir: join(root, "playwright"),
      timeout: 20_000,
    });
    const observe = (window) => {
      window.on("pageerror", () => errors.push("pageerror"));
      window.on("crash", () => errors.push("renderer-crash"));
      window.on("console", (message) => { if (message.type() === "error") errors.push("console-error"); });
      window.on("dialog", (dialog) => { void dialog.dismiss().catch(() => undefined); });
    };
    app.on("console", (message) => { if (message.type() === "error") errors.push("console-error"); });
    const context = app.context();
    context.on("page", observe);
    context.pages().forEach(observe);
    await context.tracing.start({ screenshots: true, snapshots: true });
    tracing = true;
    page = await app.firstWindow({ timeout });
    page.setDefaultTimeout(timeout);
    await page.waitForFunction(async () => {
      try {
        const snapshot = await window.moshi?.invoke("snapshot:get");
        return Array.isArray(snapshot?.hosts) && Array.isArray(snapshot.tasks) && snapshot.stages?.length > 0;
      } catch {
        return false;
      }
    }, undefined, { timeout });
    await assertIsolation();
    await openBoard();
    await mainCard().waitFor({ state: "visible" });
  }

  async function saveTrace(path) {
    if (!app || !tracing) return;
    tracing = false;
    await bounded(app.context().tracing.stop({ path }), "Saving the Electron trace timed out");
    tracePath = path;
  }

  async function stop(keepProfile = false) {
    if (!root) return;
    const problems = [];
    const child = app?.process();
    let known = [];
    if (app) {
      await saveTrace(join(root, "playwright", "last-launch.zip")).catch((error) => problems.push(error));
      known = await profileProcesses(root, child.pid).catch((error) => { problems.push(error); return []; });
      try {
        await bounded(app.close(), "Electron shutdown timed out");
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        problems.push(error);
      }
      app = undefined;
      page = undefined;
    }
    // Also sweep after failed launches where Playwright never returned the child handle.
    let cleaned = true;
    if (launchAttempted) {
      try {
        await reapProfileProcesses(root, undefined, known);
      } catch (error) {
        cleaned = false;
        problems.push(error);
      }
    }
    if (cleaned && !keepProfile) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
    if (problems.length) throw new AggregateError(problems, "Isolated Electron teardown failed");
  }

  async function assertHealthy() {
    const runtime = await readIfPresent(join(root, "test-runtime-state.jsonl"));
    const events = (runtime ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line).event);
    const failures = events.filter((event) => ["main-exception", "startup-error", "renderer-gone", "renderer-console-error"].includes(event));
    assert.deepEqual([...errors, ...failures], [], "Electron reported errors");
    assert(page && !page.isClosed(), "The Electron window closed unexpectedly");
  }

  async function assertExposed(locator) {
    await locator.waitFor({ state: "visible" });
    await poll(() => locator.evaluate(hitPosition, true), "A core control is clipped or covered", 2_000);
    assert(await locator.isEnabled(), "A core control is disabled");
  }

  async function openWorktreeForm(double) {
    await openBoard();
    const source = locate("board.source-add");
    await (double ? source.dblclick() : source.click());
    const shellButton = locate("worktree.submit");
    if (!await shellButton.isVisible()) {
      await page.locator(`${form} button.new-session__agent`).click();
      await page.locator(`${form} [role="menuitemradio"]`).getByText(/^(终端|Terminal)$/u).click();
    }
    await shellButton.waitFor({ state: "visible" });
    await page.locator(branchButton).click();
    await locate("worktree.name").waitFor({ state: "visible" });
  }

  async function awaitFormSubmission() {
    // Waiting until the form actually closes lets the subsequent board action
    // observe the completed session, even if worktree creation is asynchronous.
    await page.locator(form).waitFor({ state: "hidden" });
    await openBoard();
  }

  async function assertBoardMove() {
    assert(movedCardId && restartPid && restartPid !== app.process().pid, "Expected a card move followed by an Electron restart");
    const card = locate("board.fixture-card");
    await card.waitFor({ state: "visible" });
    assert.equal(await card.count(), 1, "The worktree must appear exactly once");
    const state = await card.evaluate((button) => ({
      id: button.closest("[data-workspace-board-card-id]")?.getAttribute("data-workspace-board-card-id"),
      status: button.closest("[data-workspace-status-drop-target]")?.getAttribute("data-workspace-status"),
    }));
    assert.deepEqual(state, { id: movedCardId, status: "todo" }, "The same card must reload in the destination lane");
    const persisted = await readIfPresent(join(root, "userData", "worktree-sidebar-state.json"));
    assert.equal(JSON.parse(persisted ?? "{}").worktreeStatuses?.[movedCardId], "todo", "The move must also be present in the board store");
    await assertSubmission();
  }

  async function assertSubmission() {
    const repo = join(root, fixtureDirectory);
    const git = async (...args) => (await exec("git", args, { cwd: repo, env, timeout })).stdout;
    const worktreeRoot = join(root, "home", ".moshi", "worktrees");
    const [worktrees, refs, directories] = await Promise.all([
      git("worktree", "list", "--porcelain", "-z"),
      git("for-each-ref", "--format=%(refname:short)", "refs/heads/"),
      readdir(worktreeRoot).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }),
    ]);
    const linked = worktrees.split("\0\0").filter(Boolean).slice(1);
    assert(linked.length <= 1, "Submission created duplicate worktrees");
    assert.deepEqual(refs.trim().split("\n").sort(), linked.length ? ["main", fixtureBranch].sort() : ["main"], "Submission left unexpected branch refs");
    assert.equal(directories.length, linked.length, "Submission left unexpected worktree directories");
    if (fixtureBranch && scenario.variables.rhythm !== "restart-mid-flow") assert.equal(linked.length, 1);
    if (!linked.length) {
      if (fixtureBranch) assert.equal(await locate("board.fixture-card").count(), 0, "An interrupted submission left an orphan card");
      assert.equal(await page.locator(`${board} ${cardSelector}`).count(), 1, "Canceled submission left an extra card");
      return;
    }
    assert(fixtureBranch, "A worktree appeared without a submission");
    const fields = linked[0].split("\0");
    assert(fields.includes(`branch refs/heads/${fixtureBranch}`), "Worktree has an unexpected branch");
    const path = await realpath(fields[0].slice("worktree ".length));
    const fromRoot = relative(root, path);
    assert(fromRoot && !isAbsolute(fromRoot) && !/^\.\.(?:\/|$)/u.test(fromRoot), "Worktree escaped the isolated profile");
    const card = locate("board.fixture-card");
    await card.waitFor({ state: "visible" });
    assert.equal(await card.count(), 1, "A worktree must have exactly one board card");
    assert((await card.getAttribute("title"))?.split("\n")[0] === path, "Board card points to a different worktree");
  }

  async function listControls() {
    assert(page, "The Electron window is unavailable");
    return Promise.all([...Object.keys(selectors), "board.fixture-card"].map(async (id) => {
      if (id === "board.fixture-card" && !fixtureBranch) return { id, visible: false, enabled: false };
      const locator = locate(id);
      const visible = await locator.isVisible();
      return { id, visible, enabled: visible && await locator.isEnabled() };
    }));
  }

  async function captureArtifacts(dir) {
    const screenshot = "screenshots/failure.png";
    const trace = "traces/playwright.zip";
    const artifacts = {};
    if (page && !page.isClosed()) {
      try {
        await mkdir(join(dir, "screenshots"), { recursive: true, mode: 0o700 });
        await page.screenshot({ path: join(dir, screenshot), timeout: 5_000 });
        artifacts.screenshot = screenshot;
      } catch {
        // A crashed renderer can still have a Playwright trace.
      }
    }
    try {
      await mkdir(join(dir, "traces"), { recursive: true, mode: 0o700 });
      if (tracing) await saveTrace(join(dir, trace));
      else if (tracePath) await copyFile(tracePath, join(dir, trace));
      else return artifacts;
      artifacts.trace = trace;
    } catch (error) {
      if (!artifacts.screenshot) throw error;
    }
    return artifacts;
  }

  return {
    async beginScenario(initialState) {
      await stop();
      executablePath = requireElectronExecutable();
      try {
        await access(join(applicationDirectory, "out/main/index.js"), constants.R_OK);
      } catch {
        throw new Error("Built Electron main entry is missing. Run npm run build before live exploration.");
      }
      root = await realpath(await mkdtemp("/tmp/mh-"));
      env = isolatedEnvironment(root);
      scenario = initialState;
      if (scenario.variables.timezone) env.TZ = scenario.variables.timezone;
      fixtureBranch = movedCardId = restartPid = tracePath = undefined;
      searchText = "";
      screenshots = 0;
      errors = [];
      launchAttempted = false;
      await prepareFixture(root, env);
      await launch();
    },
    listControls,
    summarizeControls: listControls,
    async executeAction(input) {
      const { type, target, text, to, key, width, height } = validateAction(input);
      assert(page, "The Electron window is unavailable");
      const control = target ? locate(target) : undefined;
      switch (type) {
        case "click":
        case "doubleClick":
          if (target === "board.source-add") {
            await openWorktreeForm(type === "doubleClick");
            break;
          }
          if (target === "worktree.submit") {
            const name = locate("worktree.name");
            if (await name.isVisible()) await name.press("Enter");
            fixtureBranch = await page.locator(`${branchButton} .new-session__mono`).innerText();
          }
          await (type === "click" ? control.click() : control.dblclick());
          if (target === "worktree.cancel") await awaitFormSubmission();
          break;
        case "fill":
          await control.fill(text);
          if (target === "board.search") searchText = text;
          break;
        case "press":
          await control.press(key);
          if (target === "board.search" && key === "Escape") searchText = "";
          if (target === "worktree.name" && key === "Escape") {
            // The first Escape closes the name popover. Cancel the containing form as well.
            await locate("worktree.cancel").click();
            await awaitFormSubmission();
          }
          break;
        case "waitVisible":
          if (target.startsWith("board.") && fixtureBranch) await awaitFormSubmission();
          await control.waitFor({ state: "visible" });
          break;
        case "drag": {
          const destination = locate(to);
          await control.scrollIntoViewIfNeeded();
          await destination.waitFor({ state: "visible" });
          let from, end;
          await poll(async () => {
            from = await control.evaluate(hitPosition, false);
            end = await destination.evaluate(hitPosition, false);
            return Boolean(from && end);
          }, "Drag source or drop target is clipped or covered", 2_500);
          if (target === "board.fixture-card" && to === "board.destination-lane") {
            const source = await control.evaluate((button) => ({
              id: button.closest("[data-workspace-board-card-id]")?.getAttribute("data-workspace-board-card-id"),
              status: button.closest("[data-workspace-status-drop-target]")?.getAttribute("data-workspace-status"),
            }));
            assert(source.id && source.status === "in-progress", "New worktree was missing from the source lane");
            movedCardId = source.id;
          }
          await page.mouse.move(from.x, from.y);
          await page.mouse.down();
          try {
            await page.mouse.move(end.x, end.y, { steps: 12 });
          } finally {
            await page.mouse.up();
          }
          if (movedCardId && target === "board.fixture-card" && to === "board.destination-lane") {
            await poll(async () => {
              const stored = await readIfPresent(join(root, "userData", "worktree-sidebar-state.json"));
              return JSON.parse(stored ?? "{}").worktreeStatuses?.[movedCardId] === "todo";
            }, "The card move did not reach the board store");
          }
          break;
        }
        case "resize": {
          const browserWindow = await app.browserWindow(page);
          try {
            await browserWindow.evaluate((window, size) => window.setSize(size.width, size.height), { width, height });
          } finally {
            await browserWindow.dispose();
          }
          break;
        }
        case "restart":
          restartPid = app.process().pid;
          await assertHealthy();
          await stop(true);
          await launch();
          searchText = "";
          break;
        case "screenshot":
          await page.screenshot({ path: join(root, "playwright", `step-${++screenshots}.png`), timeout: 5_000 });
          break;
      }
    },
    async assertInvariant(id, phase, action) {
      await assertHealthy();
      switch (id) {
        case "board-card-moves-once-and-survives-restart":
          await assertBoardMove();
          break;
        case "small-window-critical-controls-operable": {
          const size = await app.evaluate(({ BrowserWindow }) => {
            const window = BrowserWindow.getAllWindows()[0];
            return { current: window.getSize(), minimum: window.getMinimumSize() };
          });
          assert.deepEqual(size, { current: [820, 600], minimum: [820, 600] });
          for (const id of ["board.search", "board.filter"]) await assertExposed(locate(id));
          const filterDialog = locate("board.filter-dialog");
          await assertExposed(filterDialog);
          const sortControl = filterDialog.getByRole("radio").first();
          await assertExposed(sortControl);
          await sortControl.press("Escape");
          await filterDialog.waitFor({ state: "hidden" });
          await assertExposed(page.locator(boardClose));
          break;
        }
        case "board-input-no-corruption": {
          assert.equal(phase, "afterAction");
          const search = locate("board.search");
          assert.deepEqual([...(await search.inputValue())], [...searchText], "Search field changed the entered code points");
          if (action?.type === "fill" && action.target === "board.search") {
            const query = action.text.trim().toLowerCase();
            const matches = query.length > 200 || !query || query.split(/\s+/u).every((term) => fixtureName.includes(term));
            await mainCard().waitFor({ state: matches ? "visible" : "hidden" });
            assert.equal(await search.getAttribute("aria-invalid"), query.length > 200 ? "true" : null);
          }
          break;
        }
        case "board-search-remains-operable": {
          const search = locate("board.search");
          await assertExposed(search);
          if (await search.inputValue()) {
            await assertExposed(page.locator(searchClear));
            await page.locator(searchClear).click();
          }
          assert.equal(await search.inputValue(), "");
          await mainCard().waitFor({ state: "visible" });
          await search.fill("no-such-workspace");
          await mainCard().waitFor({ state: "hidden" });
          await search.fill(fixtureName);
          await mainCard().waitFor({ state: "visible" });
          await page.locator(searchClear).click();
          assert.equal(await search.inputValue(), "");
          await mainCard().waitFor({ state: "visible" });
          break;
        }
        case "submission-consistent-under-reorder":
          await assertSubmission();
          break;
        default:
          throw new Error(`Unsupported live Electron invariant: ${id}`);
      }
      await assertIsolation();
      await assertHealthy();
      return true;
    },
    captureArtifacts,
    captureFailureArtifacts: ({ evidenceDir }) => captureArtifacts(evidenceDir),
    dispose: () => stop(),
  };
}
