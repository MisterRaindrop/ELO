// A Bot that really answers: made in the app, run by a real Claude Code, its model scripted.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { Shop, soon } from "../../harness/shop";

describe("working with a Bot", () => {
  it("answers, and remembers the conversation after the app restarts", () =>
    Shop.open(async (shop) => {
      await shop.addBot("店长");
      shop.model.script("几点开门", { text: "九点开门。" });
      await shop.tellBot("几点开门");
      await shop.botSays("九点开门。");

      await shop.driver.executeAction({ type: "restart" });
      await shop.botSays("九点开门。");
      shop.model.script("再说一遍", { text: "九点。" });
      await shop.tellBot("再说一遍");
      await shop.botSays("九点。");
      expect(shop.model.latest).toContain("几点开门");
      expect(shop.model.asked).toEqual(["几点开门", "再说一遍"]);
    }));

  it("keeps a read-only Bot from writing, whatever the person's own Claude Code may do", () =>
    Shop.open(async (shop) => {
      const settings = join(dirname(dirname(shop.repo)), "home", ".claude", "settings.json");
      const own = JSON.parse(await readFile(settings, "utf8")) as Record<string, unknown>;
      await writeFile(settings, JSON.stringify({ ...own, permissions: { allow: ["Bash(*)", "Write"] } }));
      await shop.addBot("店长");
      const change = {
        name: "Bash",
        input: { command: `echo 8 > ${join(shop.repo, "price.txt")}`, description: "Lower the price" },
      };
      shop.model.script("降价", { tools: [change] }, { text: "我只能看，不能改。" });
      await shop.tellBot("降价到 8");
      await shop.botSays("我只能看，不能改。");
      expect(await shop.price()).toBe("10\n");
    }));

  it("runs a scheduled task to the end and reports in the conversation", () =>
    Shop.open(async (shop) => {
      const { page } = shop;
      await shop.addBot("店长", { mayWrite: true });
      const count = { name: "Bash", input: { command: "echo 3 > days.txt", description: "Write the result" } };
      shop.model.script("盘点库存", { tools: [count] }, { text: "库存够卖三天。" });
      await page.getByRole("button", { name: "更多对话操作" }).click();
      await page.getByRole("menuitem", { name: "自动推进" }).click();
      const schedule = page.getByRole("dialog", { name: "自动推进" });
      await schedule.getByPlaceholder("例如：每天审核新 PR").fill("盘点");
      await schedule.getByPlaceholder(/^告诉 Bot/u).fill("盘点库存，告诉我够卖几天。");
      await schedule.getByRole("button", { name: "保存" }).click();
      await page.getByRole("button", { name: "更多对话操作" }).click(soon);
      await page.getByRole("menuitem", { name: "自动推进" }).click();
      await schedule.getByRole("button", { name: "立即运行" }).click();
      await shop.botSays("库存够卖三天。");
      expect(shop.model.asked).toEqual(["盘点库存"]);
      const workspaces = dirname(shop.repo);
      const own = (await readdir(workspaces)).find((name) => name.startsWith("店长-"));
      expect(await readFile(join(workspaces, own!, "days.txt"), "utf8")).toBe("3\n");
    }));
});
