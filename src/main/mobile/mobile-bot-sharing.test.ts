import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { botShareChannels, type BotExportReview } from "../../shared/bot-package";
import { coreHostId } from "../../shared/execution-contracts";
import { cleanupSharingWorlds, host, sharingWorld } from "../bots/sharing/bot-sharing.test-support";
import { MobileBotSharing } from "./mobile-bot-sharing";
import { mobileCommands, mobileReadCommands, publicResult } from "./protocol";

afterEach(cleanupSharingWorlds);

describe("paired iPhone: a Bot's sharing and computer", () => {
  it("reads where a Bot came from and its exports, with nothing of the package in it", async () => {
    const world = sharingWorld();
    const { bot } = world.makeBot("小狐");
    world.botCore.souls.save(bot.id, "# 小狐\n\n只属于这台 Mac 的灵魂。\n");
    const review = await world.call<BotExportReview>(botShareChannels.exportPrepare, { botId: bot.id, selection: {} });
    world.dialogs.save.mockResolvedValueOnce(join(world.root, "小狐.moshibot"));
    await world.call(botShareChannels.exportSave, { candidateId: review.candidateId });
    const phone = new MobileBotSharing(world.sharing, world.computers, world.botCore);
    const status = phone.status({ botId: bot.id });
    expect(status).toMatchObject({ botId: bot.id, sharedFrom: null, exports: [{ fileName: "小狐.moshibot", parts: { skills: 0, memory: 0 } }] });
    expect(JSON.stringify(status)).not.toContain("只属于这台 Mac 的灵魂");
    expect(() => phone.status({ botId: "nobody" })).toThrow("Bot 不存在");
  });

  it("reads and picks the Bot's computer as the Mac does, with no host login in the answer", async () => {
    const world = sharingWorld({ hosts: [host("gpu", { displayName: "GPU 机", privateKeyPath: "/Users/me/.ssh/id_gpu" }), host("build")] });
    const { bot } = world.makeBot("小狐", { hostIds: ["gpu"] });
    const phone = new MobileBotSharing(world.sharing, world.computers, world.botCore);
    const before = await phone.computer({ botId: bot.id });
    expect(before).toMatchObject({ current: null, label: null });
    expect(before.rows.map((row) => row.hostId)).toEqual([coreHostId, "gpu"]);
    const after = await phone.setComputer({ botId: bot.id, hostId: "gpu" });
    expect(after).toMatchObject({ current: "gpu", label: "GPU 机" });
    expect(JSON.stringify(publicResult(after))).not.toContain("id_gpu");
    await expect(phone.setComputer({ botId: bot.id, hostId: "build" })).rejects.toThrow("不在 小狐 可以用的主机里");
    expect((await phone.setComputer({ botId: bot.id, hostId: null })).current).toBeNull();
    await expect(phone.setComputer({ botId: bot.id })).rejects.toThrow("请选择一台电脑");
  });

  it("keeps reads out of replay and lets the phone change only the computer", () => {
    for (const command of ["mobile:bot-sharing", "mobile:bot-computer"]) expect(mobileCommands.has(command) && mobileReadCommands.has(command)).toBe(true);
    expect(mobileCommands.has("mobile:bot-computer-set") && !mobileReadCommands.has("mobile:bot-computer-set")).toBe(true);
    // Core's private chat import is classified here for Rust firewall parity.
    expect([...mobileCommands].filter((command) => /export|import/iu.test(command))).toEqual(["remote-chat:import"]);
  });
});
