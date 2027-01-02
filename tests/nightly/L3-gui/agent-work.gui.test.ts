// What people use ELO for, from the first click to the commit: a real Claude Code or Codex, in the real app,
// on a real repository. Only the model's words are scripted (see stand-in-model.ts).
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { Shop, soon } from "../../harness/shop";
import type { Answer } from "../../harness/stand-in-model";

const exec = promisify(execFile);

const writesPrice = (repo: string): Answer[] => [
  { text: "我来改价格。", tools: [{ name: "Write", input: { file_path: join(repo, "price.txt"), content: "8\n" } }] },
  { text: "改完了。" },
];

/** One lesson as the Knowledge Base keeps it: a file in its own git repository. */
async function knowledgeEntry(root: string, repo: string): Promise<void> {
  const knowledge = join(root, "userData", "plugins", "knowledge", "knowledge");
  await mkdir(join(knowledge, "experience", "shop"), { recursive: true });
  await writeFile(
    join(knowledge, "experience", "shop", "price.md"),
    [
      "---",
      'id: "experience/shop/price"',
      'title: "改价格前先看进价"',
      'kind: "experience"',
      "tags: []",
      'keywords: ["price"]',
      "hosts: []",
      `project: ${JSON.stringify(repo)}`,
      'created: "2026-12-16T07:15:12.839Z"',
      'updated: "2026-12-16T07:15:12.839Z"',
      "sources: []",
      'status: "active"',
      "---",
      "# 改价格前先看进价",
      "",
      "进价 7 元，price.txt 不能低于它。",
      "",
    ].join("\n"),
  );
  const author = ["-c", "user.name=ELO E2E", "-c", "user.email=e2e@example.invalid"];
  for (const args of [
    ["init", "-b", "main"],
    ["add", "."],
    [...author, "commit", "-m", "First"],
  ]) {
    await exec("git", args, { cwd: knowledge });
  }
}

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
      await knowledgeEntry(dirname(dirname(shop.repo)), shop.repo);
      shop.model.script("降价", ...writesPrice(shop.repo));
      await shop.start("降价到 8");
      await shop.decide(/^允许/u);
      await shop.sees("改完了。");
      const panel = await shop.openSourceControl();
      const recalled = panel.getByTestId("knowledge-recall-banner");
      await recalled.getByText("改价格前先看进价").first().waitFor({ state: "visible", timeout: 30_000 });
    }));

  it("keeps the old knowledge base, adds a reviewed lesson and finds a new conversation", () =>
    Shop.open(
      async (shop) => {
        shop.model.script("斑马价签", { text: "斑马价签已经核对。" });
        await shop.start("核对斑马价签");
        await shop.sees("斑马价签已经核对。");

        const wiki = await shop.openKnowledge();
        const shows = (text: string) => expect.poll(() => wiki.text(), { timeout: 30_000 }).toContain(text);
        await wiki.click("知识");
        await shows("改价格前先看进价");
        await wiki.click("待审核");
        await shows("改完价格要重印价签");
        await wiki.click("改完价格要重印价签");
        await wiki.click("通过");
        await expect
          .poll(() => shop.inKnowledge("log", "--format=%s%n%b", "--name-only"), { timeout: 30_000 })
          .toMatch(/experience\/(?!shop\/price\.md).+\.md/u);
        await wiki.click("知识");
        await shows("改完价格要重印价签");

        // It reads the conversations of a computer only once that computer is chosen.
        await wiki.click("原始会话");
        await wiki.click("选择采集主机");
        const computer = shop.page.locator(".plugin-settings__host-item").first();
        await computer.click();
        await expect.poll(() => computer.locator("input").isChecked()).toBe(true);
        await shop.page.getByRole("button", { name: "保存设置" }).click();
        await shop.page.getByText("设置已保存").first().waitFor();
        await shop.page.getByRole("button", { name: "返回应用" }).click();
        await wiki.click("原始会话");
        await wiki.click("立即收集");
        await shows("斑马价签");
        expect(await shop.engineRuns()).toBe(true);
      },
      {
        prepare: async (root, repo) => {
          await knowledgeEntry(root, repo);
          const now = Date.now();
          const id = "5f0c8c5e-3f1b-4d57-9a53-0d9a6b7c1e22";
          const items = join(root, "userData", "plugins", "knowledge", "pending", "items");
          await mkdir(items, { recursive: true });
          await writeFile(
            join(items, `${id}.json`),
            JSON.stringify({
              id,
              kind: "experience",
              action: "create",
              title: "改完价格要重印价签",
              body: "## 步骤\n\n1. 改 price.txt\n2. 重印价签",
              tags: ["price"],
              hosts: [],
              project: repo,
              sources: [],
              origin: "mcp",
              proposedBy: "Claude",
              createdAt: now - 86_400_000,
              updatedAt: now - 86_400_000,
              revision: 1,
            }),
          );
        },
      },
    ));

  it("lists this Mac's simulators and phones", () =>
    Shop.open(async (shop) => {
      shop.model.script("你好", { text: "你好。" });
      await shop.start("你好");
      await shop.sees("你好。");
      const panel = await shop.openSurface("Devices");
      // Which ones there are depends on the machine, and none is an answer too. A refusal is not.
      const { stdout } = await exec("xcrun", ["simctl", "list", "devices", "booted", "--json"]);
      const booted = Object.values(
        (JSON.parse(stdout) as { devices: Record<string, { name: string }[]> }).devices,
      ).flat();
      if (booted[0]) await panel.getByText(booted[0].name).first().waitFor({ state: "visible", timeout: 30_000 });
      await expect
        .poll(
          () =>
            panel
              .getByRole("button", { name: /^(?:刷新|Refresh)/u })
              .first()
              .isEnabled(),
          soon,
        )
        .toBe(true);
      expect(await panel.innerText()).not.toMatch(/Unsupported IPC|legacy-node/u);
    }));

  it("continues the same conversation after the app restarts", () =>
    Shop.open(async (shop) => {
      shop.model.script("记住", { text: "记住了。" });
      await shop.start("记住暗号是海棠");
      await shop.sees("记住了。");
      await shop.restartInto("记住暗号是海棠");
      await shop.sees("记住了。");
      shop.model.script("暗号是什么", { text: "海棠。" });
      await shop.say("暗号是什么");
      await shop.sees("海棠。");
      expect(shop.model.latest).toContain("记住暗号是海棠");
      expect(shop.model.asked).toEqual(["记住", "暗号是什么"]);
    }));

  it("runs the agent in a terminal", () =>
    Shop.open(
      async (shop) => {
        shop.model.script("降价", ...writesPrice(shop.repo));
        await shop.start("降价到 8");
        await shop.page
          .locator(".xterm")
          .first()
          .waitFor({ state: "visible", ...soon });
        await expect.poll(() => shop.price(), soon).toBe("8\n");
        expect(shop.model.asked).toEqual(["降价"]);
      },
      { surface: "terminal" },
    ));

  it("runs a command of Codex only after the person allows it, and continues after a restart", () =>
    Shop.open(
      async (shop) => {
        const lower = { name: "exec_command", input: { cmd: "echo 8 > price.txt" } };
        shop.model.script("先改一次", { text: "我来改价格。", tools: [lower] });
        await shop.start("先改一次价格");
        await shop.chat.locator(".ci-actions").waitFor({ state: "visible", ...soon });
        expect(await shop.price()).toBe("10\n");
        // Unlike Claude Code, Codex offers no way to refuse and go on.
        await shop.decide("拒绝并停止这一轮");
        await shop.sees("已中断这一轮。");
        expect(await shop.price()).toBe("10\n");

        shop.model.script("再改一次", { tools: [lower] }, { text: "改完了。" });
        await shop.say("再改一次价格");
        await shop.decide(/^允许(?!并)/u);
        await shop.sees("改完了。");
        expect(await shop.price()).toBe("8\n");

        await shop.restartInto("改一次价格");
        await shop.sees("改完了。");
        shop.model.script("改过几次", { text: "一次。" });
        await shop.say("你改过几次");
        await shop.sees("一次。");
        expect(shop.model.latest).toContain("再改一次价格");
      },
      { codex: true },
    ));
});
