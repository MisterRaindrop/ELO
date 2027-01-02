import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { _electron, type ElectronApplication, type Locator, type Page } from "playwright";
import { ipcChannels, type AppSnapshot } from "../../../src/shared/contracts";
import { isolatedTestEnvironment } from "../../../src/main/runtime-profile";
import type { ActionStep, ActionTarget, AppDriver, AppError, AppMetrics, StopOptions } from "../app-driver";
// @ts-expect-error Shared with the standalone Node ESM driver.
import { profileProcesses, reapProfileProcesses, requireElectronExecutable } from "./electron-runtime.mjs";

const actionTimeout = 12_000;
const defaultApplicationDirectory = resolve(import.meta.dirname, "../../..");

interface DriverOptions {
  /** Off for an app that stays open for minutes: its trace takes longer to save than `stop` allows. */
  trace?: boolean;
  readySelector: string;
  applicationDirectory?: string;
  artifactsDirectory?: string;
  dialogPath?: string;
  prepareProfile?(root: string, env: Record<string, string>): Promise<void>;
}

interface RuntimeEvent {
  event: string;
  pid: number;
  detail?: string;
}

interface ProcessRow {
  pid: number;
  rss: number;
  started: string;
}

async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class ElectronPlaywrightDriver implements AppDriver {
  private root?: string;
  private env?: Record<string, string>;
  private app?: ElectronApplication;
  private page?: Page;
  private mainPid?: number;
  private timeToInteractiveMs?: number;
  private tracing = false;
  private run = 0;
  private readonly actions: ActionStep[] = [];
  private readonly errors: AppError[] = [];
  private savedRuntimeEvents: RuntimeEvent[] = [];
  private readonly applicationDirectory: string;

  constructor(private readonly options: DriverOptions) {
    this.applicationDirectory = options.applicationDirectory ?? defaultApplicationDirectory;
  }

  async launch(): Promise<void> {
    if (this.app) throw new Error("Electron is already running");
    try {
      const executablePath = requireElectronExecutable();
      if (!this.root) {
        this.root = await realpath(await mkdtemp("/tmp/mh-"));
        this.savedRuntimeEvents = [];
        this.env = isolatedTestEnvironment(this.root, {
          ...process.env,
          MOSHI_TEST_PROFILE_ID: undefined,
          MOSHI_TEST_MODE: "1",
          MOSHI_TEST_DIALOG_PATH: this.options.dialogPath,
        });
        for (const directory of [this.env.HOME, this.env.TMPDIR, this.env.XDG_RUNTIME_DIR, join(this.root, "playwright")]) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
        }
        await this.options.prepareProfile?.(this.root, this.env);
      }
      this.run++;
      this.timeToInteractiveMs = undefined;
      const started = performance.now();
      // Electron resolves package.json's out/main/index.js and keeps getAppPath()
      // at the application root, where the daemon and bundled resources live.
      this.app = await _electron.launch({
        executablePath,
        args: [this.applicationDirectory],
        cwd: this.getIsolationRoot(),
        env: this.env,
        chromiumSandbox: true,
        artifactsDir: join(this.getIsolationRoot(), "playwright"),
        timeout: 20_000,
      });
      const child = this.app.process();
      this.mainPid = child.pid;
      this.observeProcess(child);
      this.app.on("console", (message) => {
        if (message.type() === "error") this.errors.push({ source: "console-error", pid: child.pid, message: message.text() });
      });
      const seen = new Set<Page>();
      const observePage = (page: Page): void => {
        if (seen.has(page)) return;
        seen.add(page);
        page.on("pageerror", (error) => this.errors.push({ source: "pageerror", message: error.stack ?? error.message }));
        page.on("console", (message) => {
          if (message.type() === "error") this.errors.push({ source: "console-error", message: message.text() });
        });
        page.on("crash", () => this.errors.push({ source: "renderer-crash", message: page.url() }));
        page.on("dialog", (dialog) => { void dialog.dismiss().catch(() => undefined); });
      };
      const context = this.app.context();
      context.on("page", observePage);
      context.pages().forEach(observePage);
      if (this.options.trace !== false) {
        await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
        this.tracing = true;
      }
      this.page = await this.app.firstWindow({ timeout: actionTimeout });
      this.page.setDefaultTimeout(actionTimeout);
      await this.page.waitForFunction(async (channel) => {
        const bridge = (globalThis as { moshi?: { invoke(name: string): Promise<AppSnapshot> } }).moshi;
        if (!bridge?.invoke) return false;
        try {
          const result = await bridge.invoke(channel);
          return Array.isArray(result.tasks) && Array.isArray(result.hosts);
        } catch {
          return false;
        }
      }, ipcChannels.snapshotGet, { timeout: actionTimeout });
      await this.page.locator(this.options.readySelector).click({ trial: true });
      this.timeToInteractiveMs = Math.round(performance.now() - started);
    } catch (error) {
      const message = stripVTControlCharacters(error instanceof Error ? error.message : String(error));
      this.errors.push({ source: "launch", message });
      const earlyExit = /\[pid=(\d+)\] <process did exit: exitCode=(\d+|null), signal=(\w+|null)>/u.exec(message);
      if (earlyExit && !this.app) {
        this.errors.push({
          source: "process-exit",
          message: earlyExit[0],
          pid: Number(earlyExit[1]),
          exitCode: earlyExit[2] === "null" ? null : Number(earlyExit[2]),
          signal: earlyExit[3] === "null" ? null : earlyExit[3],
        });
      }
      throw error;
    }
  }

  async stop({ keepProfile = false, failure = false }: StopOptions = {}): Promise<void> {
    const root = this.root;
    if (!root) return;
    const trace = join(root, "playwright", `launch-${this.run}.zip`);
    const artifactDir = join(this.options.artifactsDirectory ?? join(this.applicationDirectory, "test-results", "gui"), root.split("/").at(-1)!);
    const problems: unknown[] = [];
    if (failure && this.page && !this.page.isClosed()) {
      await this.captureScreenshot(join(artifactDir, "failure.png")).catch((error) => problems.push(error));
    }
    if (this.app && this.tracing) {
      await within(this.app.context().tracing.stop({ path: trace }), 5_000, "Saving the Electron trace timed out")
        .catch((error) => problems.push(error));
    }
    this.tracing = false;
    // Playwright already reaps failed launches. Probe for descendants if Moshi
    // reached its main entry, even when Playwright never returned an app handle.
    const started = Boolean(this.app) || this.getRuntimeEvents().length > 0;
    const beforeClose = started
      ? await this.profileProcesses().catch((error) => { problems.push(error); return []; })
      : [];
    if (this.app) {
      const child = this.app.process();
      try {
        // Must exceed shutdownApplication()'s 12s internal teardown deadline on Linux CI runners.
        await within(this.app.close(), 20_000, "Graceful Electron shutdown timed out");
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        problems.push(error);
      }
    }
    let cleaned = false;
    try {
      if (started) await this.cleanProcesses(beforeClose);
      cleaned = true;
    } catch (error) {
      problems.push(error);
    }
    if (failure || problems.length > 0) {
      await mkdir(artifactDir, { recursive: true });
      for (let run = 1; run <= this.run; run++) {
        const name = `launch-${run}.zip`;
        await cp(join(root, "playwright", name), join(artifactDir, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") problems.push(error);
        });
      }
      await writeFile(join(artifactDir, "diagnostics.json"), JSON.stringify({
        actions: this.actions, errors: this.getErrors(), runtime: this.getRuntimeEvents(), cleanup: problems.map(String),
      }, null, 2)).catch((error) => problems.push(error));
    }
    this.app = undefined;
    this.page = undefined;
    this.mainPid = undefined;
    if (cleaned && !keepProfile) {
      this.savedRuntimeEvents = this.getRuntimeEvents();
      await rm(root, { recursive: true, force: true });
      this.root = undefined;
      this.env = undefined;
    }
    if (problems.length === 0) return;
    // A test that already failed has its own error to report; this one would replace it.
    if (failure) console.warn(`Electron teardown failed for ${root}`, problems);
    else throw new AggregateError(problems, `Electron teardown failed for ${root}`);
  }

  async restart(): Promise<void> {
    await this.stop({ keepProfile: true });
    await this.launch();
  }

  async executeAction(step: ActionStep): Promise<void> {
    this.actions.push(structuredClone(step));
    if (step.type === "restart") {
      await this.restart();
      return;
    }
    const page = this.getPage();
    switch (step.type) {
      case "click":
      case "doubleClick": {
        const { target } = step;
        const double = step.type === "doubleClick";
        if ("selector" in target) {
          const locator = this.targetLocator(target);
          await (double ? locator.dblclick() : locator.click());
        } else {
          await page.mouse.click(target.x, target.y, { clickCount: double ? 2 : 1 });
        }
        break;
      }
      case "fill": await page.locator(step.selector).fill(step.value); break;
      case "press":
        await (step.selector ? page.locator(step.selector).press(step.key) : page.keyboard.press(step.key));
        break;
      case "drag": {
        const from = await this.pointerPosition(step.from);
        const to = await this.pointerPosition(step.to);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        try {
          await page.mouse.move(to.x, to.y, { steps: 12 });
        } finally {
          await page.mouse.up();
        }
        break;
      }
      case "resize": {
        const handle = await this.getApplication().browserWindow(page);
        try {
          await handle.evaluate((window, { width, height }) => window.setSize(width, height), step);
        } finally {
          await handle.dispose();
        }
        break;
      }
      case "waitVisible": await page.locator(step.selector).waitFor({ state: "visible" }); break;
      case "screenshot": await this.captureScreenshot(step.path); break;
    }
  }

  private async pointerPosition(target: ActionTarget): Promise<{ x: number; y: number }> {
    if (!("selector" in target)) return target;
    const locator = this.targetLocator(target);
    await locator.waitFor({ state: "visible" });
    // Wait through brief reveal animations (e.g. 200ms clip-path transitions) while
    // still failing if the target stays clipped or covered.
    const deadline = Date.now() + 2_000;
    while (true) {
      const position = await locator.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const document = element.ownerDocument;
        const view = document.defaultView!;
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const right = Math.min(view.innerWidth, rect.right);
        const bottom = Math.min(view.innerHeight, rect.bottom);
        if (right <= left || bottom <= top) return undefined;
        const x = (left + right) / 2;
        const y = (top + bottom) / 2;
        return element.contains(document.elementFromPoint(x, y)) ? { x, y } : undefined;
      });
      if (position) return position;
      if (Date.now() >= deadline) throw new Error(`Pointer target is clipped or covered: ${target.selector}`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
  }

  private targetLocator(target: Extract<ActionTarget, { selector: string }>): Locator {
    const scope = this.getPage().locator(target.selector);
    return target.text === undefined ? scope : scope.getByText(target.text, { exact: true });
  }

  getRecordedActions(): readonly ActionStep[] { return structuredClone(this.actions); }

  getRuntimeEvents(): RuntimeEvent[] {
    if (!this.root) return this.savedRuntimeEvents.slice();
    try {
      return readFileSync(join(this.root, "test-runtime-state.jsonl"), "utf8").trim().split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as RuntimeEvent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  getErrors(): readonly AppError[] {
    const events = this.getRuntimeEvents().flatMap<AppError>(({ event, pid, detail }) => {
      if (event === "main-exception" || event === "startup-error") return [{ source: "main-exception", pid, message: detail ?? event }];
      if (event === "renderer-gone") return [{ source: "renderer-crash", pid, message: detail ?? event }];
      if (event === "renderer-console-error") return [{ source: "console-error", pid, message: detail ?? event }];
      return [];
    });
    return [...this.errors, ...events];
  }

  async captureScreenshot(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await this.getPage().screenshot({ path, timeout: 5_000 });
  }

  async measureMetrics(): Promise<AppMetrics> {
    if (this.timeToInteractiveMs === undefined) throw new Error("Electron has not reached its interactive state");
    const rows = await this.profileProcesses();
    if (!rows.some(({ pid }) => pid === this.mainPid)) throw new Error("Electron main process is missing from the process table");
    return {
      timeToInteractiveMs: this.timeToInteractiveMs,
      processTreeRssMB: rows.reduce((total, row) => total + row.rss, 0) / 1024,
      processCount: rows.length,
    };
  }

  getIsolationRoot(): string {
    if (!this.root) throw new Error("Electron profile has not been created");
    return this.root;
  }

  getPage(): Page {
    if (!this.page) throw new Error("Electron window is not available");
    return this.page;
  }

  getApplication(): ElectronApplication {
    if (!this.app) throw new Error("Electron is not running");
    return this.app;
  }

  async launchDuplicate(): Promise<{ pid: number; code: number | null; signal: NodeJS.Signals | null }> {
    const executable = this.getApplication().process().spawnfile;
    const child = spawn(executable, [this.applicationDirectory], {
      cwd: this.getIsolationRoot(), env: this.env, stdio: ["ignore", "ignore", "pipe"],
    });
    this.observeProcess(child);
    try {
      const result = await within(new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      }), 10_000, "The second Electron instance did not exit");
      return { ...result, pid: child.pid! };
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }

  private observeProcess(child: ChildProcess): void {
    child.stderr?.on("data", (chunk: Buffer) => {
      this.errors.push({ source: "main-stderr", pid: child.pid, message: chunk.toString("utf8") });
    });
    const recordExit = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      this.errors.push({ source: "process-exit", pid: child.pid, exitCode, signal, message: signal ?? String(exitCode) });
    };
    if (child.exitCode !== null || child.signalCode !== null) recordExit(child.exitCode, child.signalCode);
    else child.once("exit", recordExit);
  }

  private profileProcesses(): Promise<ProcessRow[]> {
    return profileProcesses(this.getIsolationRoot(), this.mainPid);
  }

  private cleanProcesses(known: readonly ProcessRow[]): Promise<void> {
    return reapProfileProcesses(this.getIsolationRoot(), this.mainPid, known);
  }
}
