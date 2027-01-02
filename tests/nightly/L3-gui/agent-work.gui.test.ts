// What people use ELO for, from the first click to the commit: a real Claude Code, in the real app,
// on a real repository. Only the model's words are scripted (see stand-in-model.ts).
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Locator, Page } from "playwright";
import { describe, expect, it } from "vitest";
import { ElectronPlaywrightDriver } from "../../harness/drivers/electron-playwright";
import { assertHealthy, hostMoshiStamp } from "../../harness/oracle";
import { type Answer, StandInModel } from "../../harness/stand-in-model";

const exec = promisify(execFile);
const soon = { timeout: 20_000 };
/** Has a test of its own below; elsewhere it would only fail the runs that happen to last long enough. */
const recallError = "domain routed to legacy-node";

class Shop {
  private constructor(
    readonly driver: ElectronPlaywrightDriver,
    readonly model: StandInModel,
    readonly repo: string,
  ) {}

  /** The app with one project, a repository whose price.txt says 10. */
  static async open(run: (shop: Shop) => Promise<void>, surface: "chat" | "terminal" = "chat"): Promise<void> {
    const stamp = await hostMoshiStamp();
    const model = await StandInModel.open();
    let repo = "";
    const driver = new ElectronPlaywrightDriver({
      readySelector: 'button.sidebar-nav-item:has-text("工作区看板")',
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
      },
    });
    let failed = false;
    try {
      await driver.launch();
      const shop = new Shop(driver, model, repo);
      if (surface === "chat") await shop.openAgentsAsChat();
      await shop.addProject();
      await run(shop);
      assertHealthy({ getErrors: () => driver.getErrors().filter(({ message }) => !message.includes(recallError)) });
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

  async openSourceControl(): Promise<Locator> {
    await this.page.locator('button.workspace__titlebar-button[aria-label="右侧 Surface 工作台"]').click();
    const panel = this.page.locator(".right-surface-panel");
    await panel.getByText("Code", { exact: true }).first().click();
    await panel.getByLabel("源码管理").first().click();
    return panel;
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

const writesPrice = (repo: string): Answer[] => [
  { text: "我来改价格。", tools: [{ name: "Write", input: { file_path: join(repo, "price.txt"), content: "8\n" } }] },
  { text: "改完了。" },
];

describe("working with an agent", () => {
  it("changes a file only after the person allows it", () =>
    Shop.open(async (shop) => {
      shop.model.script("先改一次", writesPrice(shop.repo)[0]!, { text: "好的，不改。" });
      await shop.start("先改一次价格");
      await shop.chat.getByText("允许 Write？").waitFor({ state: "visible", ...soon });
      expect(await shop.price()).toBe("10\n");
      await shop.decide("拒绝");
      await shop.sees("好的，不改。");
      expect(await shop.price()).toBe("10\n");

      shop.model.script("再改一次", ...writesPrice(shop.repo));
      await shop.say("再改一次价格");
      await shop.decide(/^允许/u);
      await shop.sees("改完了。");
      expect(await shop.price()).toBe("8\n");
      await shop.chat.getByText(/审本轮 Diff · 1 个文件/u).waitFor({ state: "visible", ...soon });
    }));

  it("hands the person's answer to the agent", () =>
    Shop.open(async (shop) => {
      const options = ["蓝色", "橙色"].map((label) => ({ label, description: `用${label}` }));
      const question = { question: "用哪种颜色？", header: "颜色", multiSelect: false, options };
      shop.model.script(
        "选颜色",
        { tools: [{ name: "AskUserQuestion", input: { questions: [question] } }] },
        { text: "收到。" },
      );
      await shop.start("帮我选颜色");
      await shop.chat.locator(".ci-option", { hasText: "橙色" }).click(soon);
      await shop.decide(/提交/u);
      await shop.sees("收到。");
      // The question itself names both colours, so look at what came back for it.
      const result = JSON.parse(shop.model.latest).at(-1);
      expect(JSON.stringify(result)).toContain("橙色");
      expect(JSON.stringify(result)).not.toContain("蓝色");
    }));

  it("keeps a queued message back after a stop and sends it once when asked to", () =>
    Shop.open(async (shop) => {
      let finish = (): void => undefined;
      shop.model.script("慢慢想", { text: "正在想……", until: new Promise<void>((resolve) => (finish = resolve)) });
      shop.model.script("下一件事", { text: "下一件事做完了。" });
      try {
        await shop.start("慢慢想");
        await shop.sees("正在想……");
        await shop.say("下一件事");
        await shop.chat.getByText("排队中 (1)").waitFor({ state: "visible", ...soon });
        await shop.chat.getByRole("button", { name: "停止", exact: true }).click();
        await shop.sees("已中断这一轮。");
        await shop.chat.getByText("当前轮次已中断，队列已暂停").waitFor({ state: "visible", ...soon });
        expect(shop.model.asked).toEqual(["慢慢想"]);
        await shop.chat.getByRole("button", { name: "恢复队列" }).click();
        await shop.sees("下一件事做完了。");
        expect(shop.model.asked).toEqual(["慢慢想", "下一件事"]);
      } finally {
        finish();
      }
    }));

  it("lets an agent work in its own worktree and commits the result from the app", () =>
    Shop.open(async (shop) => {
      const { page } = shop;
      await page.locator('.new-session [data-ns-menu="checkout"] button').click();
      await page
        .getByRole("menu", { name: "Worktree 策略" })
        .getByRole("menuitemradio", { name: /worktree/iu })
        .first()
        .click();
      await page.keyboard.press("Escape");
      shop.model.script(
        "降价",
        { tools: [{ name: "Bash", input: { command: "echo 8 > price.txt" } }] },
        { text: "改完了。" },
      );
      await shop.start("降价到 8");
      await shop.decide(/^允许/u);
      await shop.sees("改完了。");

      const worktree = (await shop.git("worktree", "list", "--porcelain"))
        .match(/^worktree (.*)$/gmu)![1]!
        .slice("worktree ".length);
      expect(await shop.price(worktree)).toBe("8\n");
      expect(await shop.price()).toBe("10\n");

      const panel = await shop.openSourceControl();
      await panel.locator(".monaco-code__change-main", { hasText: "price.txt" }).waitFor({ state: "visible", ...soon });
      await panel.getByRole("button", { name: "暂存", exact: true }).click();
      await panel.getByPlaceholder(/提交/u).fill("降价到 8");
      await panel.locator(".monaco-code__commit-submit").click();
      const branch = (await exec("git", ["branch", "--show-current"], { cwd: worktree })).stdout.trim();
      await expect.poll(() => shop.git("log", "--format=%s", branch), soon).toBe("降价到 8\nFirst");
      expect(await shop.git("show", `${branch}:price.txt`)).toBe("8");
      expect(await shop.git("log", "--format=%s", "main")).toBe("First");
    }));

  it("recalls what the knowledge base knows about the changed files", () =>
    Shop.open(async (shop) => {
      shop.model.script("你好", { text: "你好。" });
      await shop.start("你好");
      await shop.sees("你好。");
      await shop.openSourceControl();
      // The first question starts the Rust core, which takes a few seconds to answer.
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      expect(shop.driver.getErrors().filter(({ message }) => message.includes(recallError))).toEqual([]);
    }));

  it("continues the same conversation after the app restarts", () =>
    Shop.open(async (shop) => {
      shop.model.script("记住", { text: "记住了。" });
      await shop.start("记住暗号是海棠");
      await shop.sees("记住了。");
      await shop.driver.executeAction({ type: "restart" });
      await shop.page
        .locator("button.flat-project-row, .flat-session-row", { hasText: "记住暗号是海棠" })
        .first()
        .click(soon);
      await shop.sees("记住了。");
      shop.model.script("暗号是什么", { text: "海棠。" });
      await shop.say("暗号是什么");
      await shop.sees("海棠。");
      expect(shop.model.latest).toContain("记住暗号是海棠");
      expect(shop.model.asked).toEqual(["记住", "暗号是什么"]);
    }));

  it("runs the agent in a terminal", () =>
    Shop.open(async (shop) => {
      shop.model.script("降价", ...writesPrice(shop.repo));
      await shop.start("降价到 8");
      await shop.page
        .locator(".xterm")
        .first()
        .waitFor({ state: "visible", ...soon });
      await expect.poll(() => shop.price(), soon).toBe("8\n");
      expect(shop.model.asked).toEqual(["降价"]);
    }, "terminal"));
});
