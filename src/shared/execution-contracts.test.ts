import { describe, expect, it } from "vitest";
import { executionModeForMessage, workflowForMessage } from "./execution-contracts";

describe("conversation-first execution routing", () => {
  it("keeps questions as chat and promotes bounded delivery requests", () => {
    expect(executionModeForMessage("当前状态，这个会话有任务运行吗？")).toBe("chat");
    expect(executionModeForMessage("我们先聊聊这个实现思路")).toBe("chat");
    expect(executionModeForMessage("审核 5 个 PR，不要审核我自己的，逐个给结果")).toBe("supervised");
    expect(executionModeForMessage("帮我修复这个问题并完成测试")).toBe("supervised");
  });

  it("treats an attached board task or column as supervised work", () => {
    expect(executionModeForMessage("处理一下", [{ kind: "task", id: "t1", label: "修复失败" }])).toBe("supervised");
    expect(executionModeForMessage("看看这个", [{ kind: "host", id: "h1", label: "本机" }])).toBe("chat");
  });

  it("routes common engineering requests into stable workflows", () => {
    expect(workflowForMessage("审核 5 个 Example Repo PR")).toBe("pr_review");
    expect(workflowForMessage("复现 CI 里的 isolation2 失败")).toBe("ci_investigation");
    expect(workflowForMessage("实现工作项证据面板")).toBe("implementation");
    expect(workflowForMessage("把测试失败全部收尾")).toBe("test_closure");
    expect(workflowForMessage("做一次 release 发布检查")).toBe("release_check");
  });
});
