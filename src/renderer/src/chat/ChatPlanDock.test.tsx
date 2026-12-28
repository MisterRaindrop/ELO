// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatPlanDock } from "./ChatPlanDock";
import type { ChatPlanStep } from "./chat-feed";

afterEach(cleanup);

const plan: ChatPlanStep[] = [
  { title: "读取配置", status: "completed" },
  { title: "运行测试", status: "in_progress" },
  { title: "整理结果", status: "pending" },
];

describe("ChatPlanDock", () => {
  it("expands by default and counts only completed steps", () => {
    render(<ChatPlanDock language="zh-CN" plan={plan} />);
    expect(screen.getByRole("button", { expanded: true })).toHaveTextContent("计划进度 1/3");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("list")).toHaveTextContent("运行测试");
  });

  it("collapses on entering compact mode and keeps the active step in the summary", () => {
    const { rerender } = render(<ChatPlanDock language="zh-CN" plan={plan} />);
    rerender(<ChatPlanDock language="zh-CN" plan={plan} compact />);
    expect(screen.queryByRole("list")).toBeNull();
    const summary = screen.getByRole("button", { expanded: false });
    expect(summary).toHaveTextContent("计划进度 1/3");
    expect(summary).toHaveTextContent("运行测试");
    rerender(<ChatPlanDock language="zh-CN" plan={plan} />);
    expect(screen.getByRole("list")).toBeVisible();
  });

  it("keeps a manually expanded compact plan open during updates", () => {
    const { rerender } = render(<ChatPlanDock language="en" plan={plan} compact />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("list")).toBeVisible();
    rerender(<ChatPlanDock language="en" plan={plan.slice(0, 2)} compact />);
    expect(screen.getByRole("button", { expanded: true })).toHaveTextContent("Plan 1/2");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});
