// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatPlanDock, StepPlanChip } from "./ChatPlanDock";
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

  it("renders StepPlanChip with circular progress ring, failed/skipped counts, and toggles controlled ChatPlanDock", () => {
    const richPlan: ChatPlanStep[] = [
      { id: "1", title: "Step 1", status: "completed" },
      { id: "2", title: "Step 2", status: "completed" },
      { id: "3", title: "Step 3", status: "in_progress" },
      { id: "4", title: "Step 4", status: "failed" },
      { id: "5", title: "Step 5", status: "skipped" },
    ];
    const onToggle = vi.fn();
    const { rerender } = render(
      <>
        <ChatPlanDock language="zh-CN" plan={richPlan} expanded={false} onExpandedChange={onToggle} working hideWhenCollapsed />
        <StepPlanChip language="zh-CN" plan={richPlan} expanded={false} working onToggle={onToggle} />
      </>,
    );

    const chip = screen.getByTestId("step-plan-chip");
    expect(chip).toHaveTextContent("2/5 步 · 1 失败 · 1 已跳过");
    expect(chip).toHaveAttribute("aria-expanded", "false");
    expect(chip.querySelector("svg circle.step-plan-chip__progress")).toBeTruthy();
    expect(screen.queryByTestId("step-plan")).toBeNull();

    fireEvent.click(chip);
    expect(onToggle).toHaveBeenCalledOnce();

    rerender(
      <>
        <ChatPlanDock language="en" plan={richPlan} expanded onExpandedChange={onToggle} working hideWhenCollapsed />
        <StepPlanChip language="en" plan={richPlan} expanded working onToggle={onToggle} />
      </>,
    );
    expect(screen.getByTestId("step-plan-chip")).toHaveTextContent("2/5 steps · 1 failed · 1 skipped");
    const dock = screen.getByTestId("step-plan");
    expect(dock.querySelector(".chat-plan-dock__header")).toBeNull();
    expect(dock.querySelector(".chat-plan-dock__spinner")).toBeTruthy();
    expect(dock.querySelector(".chat-plan-dock__item--skipped")).toHaveTextContent("Step 5");
  });

  it("enables internal scrolling with fade mask when plan exceeds 7 steps", () => {
    const longPlan: ChatPlanStep[] = Array.from({ length: 9 }, (_, i) => ({
      id: `s-${i}`,
      title: `Step ${i + 1}`,
      status: i < 2 ? "completed" : i === 2 ? "in_progress" : "pending",
    }));
    render(<ChatPlanDock language="en" plan={longPlan} working />);
    const list = screen.getByRole("list");
    expect(list).toHaveAttribute("data-scrollable", "true");
    expect(list).toHaveClass("chat-plan-dock__list--scrollable");
    expect(screen.getAllByRole("listitem")).toHaveLength(9);
  });
});
