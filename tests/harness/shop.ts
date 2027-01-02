// The app as somebody uses it, with one project and agents whose model is scripted.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import { ElectronPlaywrightDriver } from "./drivers/electron-playwright";
import { assertHealthy, hostMoshiStamp } from "./oracle";
import { StandInModel } from "./stand-in-model";

const exec = promisify(execFile);
export const soon = { timeout: 20_000 };

export class Shop {
  private constructor(
    readonly driver: ElectronPlaywrightDriver,
    readonly model: StandInModel,
    readonly repo: string,
  ) {}

  /** The app with one project, a repository whose price.txt says 10. */
  static async open(
    run: (shop: Shop) => Promise<void>,
    {
      surface = "chat",
      codex = false,
      prepare,
    }: {
      surface?: "chat" | "terminal";
      codex?: boolean;
      /** Puts files in the profile before the app starts for the first time. */
      prepare?: (root: string, repo: string) => Promise<void>;
    } = {},
  ): Promise<void> {
    const stamp = await hostMoshiStamp();
    const model = await StandInModel.open();
    let repo = "";
    const driver = new ElectronPlaywrightDriver({
      // The app opens where it was closed: in the workspace or with a Bot.
      readySelector: 'button.sidebar-nav-item:has-text("工作区看板"), button:has-text("返回工作区")',
      dialogPath: "workspaces/shop",
      prepareProfile: async (root, env) => {
        await mkdir(join(root, "userData"), { recursive: true });
        await writeFile(join(root, "userData", "language.json"), JSON.stringify({ language: "zh-CN" }));
        repo = join(root, "workspaces", "shop");
        await mkdir(repo, { recursive: true });
        await writeFile(join(repo, "price.txt"), "10\n");
        for (const args of [
          ["init", "-b", "main"],
          ["config", "user.name", "ELO E2E"],
          ["config", "user.email", "e2e@example.invalid"],
          ["add", "."],
          ["commit", "-m", "First"],
        ]) {
          await exec("git", args, { cwd: repo, env });
        }
        await model.install(root, [repo]);
        if (codex) await model.installCodex(root, [repo]);
        await prepare?.(root, repo);
      },
    });
    let failed = false;
    try {
      await driver.launch();
      const shop = new Shop(driver, model, repo);
      if (surface === "chat") await shop.openAgentsAsChat();
      await shop.addProject();
      if (codex) await shop.pickCodex();
      await run(shop);
      assertHealthy(driver);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      await driver.stop({ failure: failed });
      await model.close();
      expect(await hostMoshiStamp(), "The host's real ~/.moshi directory changed").toEqual(stamp);
    }
  }

  get page(): Page {
    return this.driver.getPage();
  }
  get chat(): Locator {
    return this.page.locator(".chat-view");
  }
  get box(): Locator {
    return this.chat.locator(".chat-composer textarea");
  }

  price(directory = this.repo): Promise<string> {
    return readFile(join(directory, "price.txt"), "utf8");
  }
  async git(...args: string[]): Promise<string> {
    return (await exec("git", args, { cwd: this.repo })).stdout.trim();
  }

  async start(task: string): Promise<void> {
    await this.page.locator("textarea.fast-composer-card__input").fill(task);
    await this.page.locator('button.fast-composer-card__send[aria-label="开始任务"]').click();
  }
  async say(text: string): Promise<void> {
    await this.box.fill(text);
    await this.box.press("Enter");
  }
  async decide(name: string | RegExp): Promise<void> {
    await this.chat.locator(".ci-actions").getByRole("button", { name }).click(soon);
  }
  async sees(text: string): Promise<void> {
    await this.chat
      .getByText(text, { exact: true })
      .last()
      .waitFor({ state: "visible", ...soon });
  }

  async restartInto(title: string): Promise<void> {
    await this.driver.executeAction({ type: "restart" });
    await this.page.locator("button.flat-project-row, .flat-session-row", { hasText: title }).first().click(soon);
  }

  /** Makes a Bot that runs on Claude Code and opens its conversation. Like any new Bot, it may only read. */
  async addBot(name: string, { mayWrite = false } = {}): Promise<void> {
    const { page } = this;
    await page.locator("button.sidebar-nav-item", { hasText: "Bot" }).click();
    await page.getByRole("button", { name: "Bot 选项" }).click();
    await page.getByRole("menuitem", { name: "空白 Bot" }).click();
    const editor = page.getByRole("dialog", { name: "创建 Bot" });
    await editor.getByRole("button", { name: "直接填写" }).click();
    await editor.getByLabel("Bot 名称", { exact: true }).fill(name);
    await editor.getByRole("button", { name: "创建", exact: true }).click();
    await editor.waitFor({ state: "hidden" });
    const model = page.locator("button.bot-composer__model");
    await model.click();
    await page
      .getByRole("group", { name: /^Claude/u })
      .getByRole("menuitemradio")
      .first()
      .click();
    await expect.poll(() => model.innerText(), soon).not.toContain("Codex");
    if (!mayWrite) return;
    await page.locator("button.bot-composer__permission").click();
    await page.getByRole("menuitemradio", { name: /^自动/u }).click();
  }
  async tellBot(text: string): Promise<void> {
    const box = this.page.getByRole("textbox", { name: "消息", exact: true });
    await box.fill(text);
    await box.press("Enter");
  }
  async botSays(text: string): Promise<void> {
    await this.page.getByText(text, { exact: true }).last().waitFor({ state: "visible", timeout: 30_000 });
  }

  async openSurface(name: string): Promise<Locator> {
    await this.page.locator('button.workspace__titlebar-button[aria-label="右侧 Surface 工作台"]').click();
    const panel = this.page.locator(".right-surface-panel");
    await panel.getByText(name, { exact: true }).first().click();
    return panel;
  }
  async openSourceControl(): Promise<Locator> {
    const panel = await this.openSurface("Code");
    await panel.getByLabel("源码管理").first().click();
    return panel;
  }

  /** The page of the Knowledge Base. It runs in a <webview>, which Playwright does not list among the windows. */
  async openKnowledge(): Promise<{ text(): Promise<string>; click(text: string): Promise<void> }> {
    await this.page.getByRole("tab", { name: "Chat", exact: true }).click(soon);
    await this.page.locator("button.sidebar-nav-item", { hasText: "插件与知识库" }).click(soon);
    const text = (): Promise<string> =>
      this.driver.getApplication().evaluate(async ({ webContents }) => {
        const guest = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
        return guest && !guest.isLoading() ? await guest.executeJavaScript("document.body.innerText") : "";
      });
    // A real press of the mouse: the app opens its settings for a plugin only after one.
    const press = (label: string): Promise<boolean> =>
      this.driver.getApplication().evaluate(async ({ webContents }, wanted) => {
        const guest = webContents.getAllWebContents().find((contents) => contents.getType() === "webview");
        if (!guest || guest.isLoading()) return false;
        const at = await guest.executeJavaScript(`(() => {
          const button = [...document.querySelectorAll("button, [role=tab]")].find((one) =>
            one.offsetParent && !one.disabled &&
            one.innerText.trim().replace(/\\s*\\(?\\d+\\)?$/u, "").split("\\n").some((line) => line.trim() === ${JSON.stringify(wanted)}));
          if (!button) return null;
          button.scrollIntoView({ block: "nearest" });
          const { left, top, width, height } = button.getBoundingClientRect();
          const at = { x: left + width / 2, y: top + height / 2 };
          if (!button.contains(document.elementFromPoint(at.x, at.y))) return null;
          window.pressed = false;
          button.addEventListener("click", () => { window.pressed = true; }, { capture: true, once: true });
          return at;
        })()`);
        if (!at) return false;
        const zoom = guest.getZoomFactor();
        const mouse = { x: Math.round(at.x * zoom), y: Math.round(at.y * zoom), button: "left" as const, clickCount: 1 };
        guest.sendInputEvent({ type: "mouseDown", ...mouse });
        guest.sendInputEvent({ type: "mouseUp", ...mouse });
        await new Promise((resolve) => setTimeout(resolve, 100));
        // The page may have drawn the button anew in between: then it is pressed once more.
        return (await guest.executeJavaScript("window.pressed")) as boolean;
      }, label);
    await expect.poll(text, soon).not.toBe("");
    return { text, click: (label) => expect.poll(() => press(label), soon).toBe(true) };
  }
  /** Runs git in the repository of the Knowledge Base. */
  async inKnowledge(...args: string[]): Promise<string> {
    const cwd = join(this.driver.getIsolationRoot(), "userData", "plugins", "knowledge", "knowledge");
    return (await exec("git", args, { cwd })).stdout.trim();
  }
  /** Whether the Rust engine is up, rather than the Node engine standing in for it. */
  async engineRuns(): Promise<boolean> {
    const status = await this.page.evaluate(() =>
      (window as unknown as { moshi: { invoke(channel: string): Promise<{ state?: string }> } }).moshi.invoke(
        "elo-core:status",
      ),
    );
    return status.state === "connected";
  }

  private async pickCodex(): Promise<void> {
    await this.page.locator('.new-session [data-ns-menu="agent"] button').first().click();
    await this.page.getByRole("menuitemradio", { name: /^Codex/u }).click();
  }
  private async openAgentsAsChat(): Promise<void> {
    await this.page.locator("button.sidebar-footer__account").click();
    await this.page.getByRole("menuitem", { name: "设置" }).click();
    const settings = this.page.locator("section.settings-screen");
    await settings.getByText("Agent Client", { exact: true }).first().click();
    const chat = settings.getByRole("radiogroup", { name: "智能体打开方式" }).getByRole("radio", { name: /聊天/u });
    await chat.click();
    await expect.poll(() => chat.getAttribute("aria-checked")).toBe("true");
    await settings.getByRole("button", { name: "返回应用" }).click();
    await settings.waitFor({ state: "hidden" });
  }
  private async addProject(): Promise<void> {
    await this.page.locator('.new-session [data-ns-menu="project"] button').click();
    await this.page.getByRole("menuitem", { name: "新建项目" }).click();
    await this.page.getByRole("dialog", { name: "创建项目" }).getByRole("button", { name: "添加文件夹" }).click();
    await this.page.locator('.new-session [data-ns-menu="checkout"] button').waitFor({ state: "visible", ...soon });
  }
}
