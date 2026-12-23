import { describe, expect, it } from "vitest";
import type { BotRecord } from "../../shared/bot-contracts";
import { distribute, leadMayApprove, leadMayDispatch, mentionedBots } from "./group-routing";

const bot = (id: string, name: string) => ({ id, name } as BotRecord);

describe("group routing", () => {
  it("finds mentions in message order and prefers the longest name", () => {
    const members = [bot("a", "测试"), bot("b", "测试收尾"), bot("c", "审核 Bot")];
    expect(mentionedBots("@审核 Bot 看下，@测试收尾 跑一下", members).map((member) => member.id)).toEqual(["c", "b"]);
    expect(mentionedBots("@测试 你来", members).map((member) => member.id)).toEqual(["a"]);
    expect(mentionedBots("没有提到谁", members)).toEqual([]);
  });

  it("distributes targets round-robin", () => {
    expect(distribute(["s1", "s2", "s3"], ["a", "b"])).toEqual([
      { target: "s1", botId: "a" }, { target: "s2", botId: "b" }, { target: "s3", botId: "a" },
    ]);
    expect(distribute(["s1"], [])).toEqual([]);
  });

  it("applies the lead permission table across readonly, auto, and full", () => {
    expect(leadMayApprove("readonly", "low")).toBe(false);
    expect(leadMayApprove("auto", "low")).toBe(true);
    expect(leadMayApprove("auto", "high")).toBe(false);
    expect(leadMayApprove("auto", "hard_floor")).toBe(false);
    expect(leadMayApprove("full", "high")).toBe(true);
    expect(leadMayApprove("full", "hard_floor")).toBe(true);
    expect(leadMayDispatch("readonly")).toBe(false);
    expect(leadMayDispatch("auto")).toBe(true);
  });
});
