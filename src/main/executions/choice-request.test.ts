import { describe, expect, it } from "vitest";
import { authoredText, explicitChoiceRequest } from "./choice-request";

describe("explicit choice requests", () => {
  it("turns a numbered list the user must pick from into a single-choice question", () => {
    expect(explicitChoiceRequest("有两个方向：\n1. 先修复测试 - 风险低\n2. 先重构：改动大\n请选择一个？")).toEqual({
      id: "choice-1", header: "需要你选择", question: "有两个方向：", allowOther: true,
      options: [{ label: "先修复测试", description: "风险低" }, { label: "先重构", description: "改动大" }],
    });
    expect(explicitChoiceRequest("Which option should I take?\nA) Keep the API\nB) Break it")?.options.map((option) => option.label)).toEqual(["Keep the API", "Break it"]);
  });

  it("marks multi-select requests", () => {
    expect(explicitChoiceRequest("要处理哪些模块（可多选）：\n1. 前端\n2. 后端\n3. 文档")?.multiSelect).toBe(true);
  });

  it("ignores enumerated explanations, code, and quotes", () => {
    expect(explicitChoiceRequest("我做了这些修改：\n1. 修了空指针\n2. 补了测试\n全部测试通过。")).toBeUndefined();
    expect(explicitChoiceRequest("请选择：\n```\n1. a\n2. b\n```")).toBeUndefined();
    expect(explicitChoiceRequest("> 请选择：\n> 1. a\n> 2. b")).toBeUndefined();
    expect(explicitChoiceRequest("请选择：\n1. 只有一项")).toBeUndefined();
  });

  it("keeps authored text only", () => {
    expect(authoredText("看这里 `@甲`\n> @乙 引用\n```\n@丙\n```\n@丁 请处理")).not.toMatch(/@甲|@乙|@丙/u);
    expect(authoredText("@丁 请处理")).toContain("@丁");
  });
});
