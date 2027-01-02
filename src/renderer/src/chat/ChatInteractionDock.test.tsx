// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatInteraction, ChatQuestion, ChatReviewInteraction } from "../../../shared/chat-interaction";
import type { DictationAdapter } from "./ChatDictationButton";
import { ChatInteractionDock, type ChatInteractionDockProps } from "./ChatInteractionDock";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const base = {
  id: "interaction",
  revision: 1,
  title: "Request",
  source: { agent: "codex", transport: "codex" },
} as const;
const first: ChatQuestion = {
  id: "color",
  question: "Color?",
  header: "Theme",
  selection: "single",
  required: true,
  allowOther: true,
  isSecret: false,
  options: [
    { id: "red", label: "Red", description: "Warm" },
    { id: "blue", label: "Blue" },
    { id: "green", label: "Green" },
  ],
};
const questions = {
  ...base,
  kind: "question",
  submission: "batch",
  canSkip: true,
  canDecline: true,
  questions: [first],
} as const;
const decisions = [
  { id: "deny", label: "Reject", effect: "deny", comment: "optional", defaultFocus: true },
  { id: "yes", label: "Allow", effect: "allow", comment: "none", scope: "once" },
] as const;
const review: ChatReviewInteraction = {
  ...base,
  kind: "review",
  artifact: {
    id: "doc",
    title: "New plan",
    revision: "v3",
    kind: "markdown",
    mimeType: "text/markdown",
    fileName: "plan.md",
    path: "/tmp/plan.md",
    summary: "**Summary**",
    inlineContent: "Review this",
  },
  decisions: [
    { id: "edit", label: "Request changes", effect: "revise", comment: "optional" },
    { id: "go", label: "Approve", effect: "continue", comment: "none" },
  ],
  testPlan: [{ id: "1", status: "proposed", title: "Run suite" }],
};

function setup(interaction?: ChatInteraction, overrides: Partial<ChatInteractionDockProps> = {}) {
  const onAnswer = vi.fn<ChatInteractionDockProps["onAnswer"]>().mockResolvedValue(undefined);
  const focusRef = createRef<HTMLDivElement>();
  const props: ChatInteractionDockProps = {
    agent: "codex",
    language: "en",
    focusRef,
    onAnswer,
    prompt: { id: "p", title: "Legacy", kind: "question", options: [], interaction },
    ...overrides,
  };
  const view = render(<ChatInteractionDock {...props} />);
  return { ...view, props, onAnswer, root: focusRef.current! };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));

describe("ChatInteractionDock", () => {
  it("allows free paging but returns to the first unanswered required page on submit", () => {
    const { onAnswer } = setup({ ...questions, questions: [first, { ...first, id: "second", question: "Again?" }] });
    click("Next");
    fireEvent.click(screen.getByText("Green"));
    click(/Submit/);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeVisible();
    fireEvent.click(screen.getByText("Blue"));
    click(/Continue/);
    expect(screen.getByRole("radio", { name: "Green" })).toBeChecked();
    click(/Submit/);
    expect(onAnswer).toHaveBeenCalledWith("p", ["blue", "green"], undefined, expect.anything());
  });

  it("marks an explicit skip and never sends a choice for that page", () => {
    const { onAnswer } = setup(questions);
    fireEvent.click(screen.getByText("Red"));
    click("Skip");
    expect(onAnswer).toHaveBeenCalledWith(
      "p",
      [],
      undefined,
      expect.objectContaining({
        answers: [{ questionId: "color", optionIds: [], skipped: true }],
      }),
    );
  });

  it("uses decline only when explicitly clicked", () => {
    const { onAnswer } = setup(questions);
    click("Decline");
    expect(onAnswer).toHaveBeenCalledWith("p", [], undefined, { kind: "question", action: "decline", answers: [] });
  });

  it("supports Ctrl+Enter from a focused review with no comment field", () => {
    const { root, onAnswer } = setup({ ...review, decisions: [review.decisions[1]] });
    act(() => root.focus());
    fireEvent.keyDown(document.activeElement!, { key: "Enter", ctrlKey: true });
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("keeps both pages editable and submits one batch with legacy arguments", () => {
    const { root, onAnswer } = setup({
      ...questions,
      questions: [first, { ...first, id: "note", question: "Why?", selection: "text", options: [] }],
    });
    act(() => root.focus());
    const red = screen.getByRole("radio", { name: /Red/ });
    expect(red).toHaveFocus();
    fireEvent.keyDown(red, { key: "1" });
    fireEvent.keyDown(red, { key: "Enter" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "ocean" } });
    click("Previous");
    expect(screen.getByRole("radio", { name: /Red/ })).toBeChecked();
    fireEvent.click(screen.getByText("Blue"));
    fireEvent.keyDown(screen.getByRole("radio", { name: "Blue" }), { key: "ArrowRight" });
    expect(screen.getByRole("textbox")).toHaveValue("ocean");
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", ctrlKey: true });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith("p", ["blue"], "ocean", {
      kind: "question",
      action: "accept",
      answers: [
        { questionId: "color", optionIds: ["blue"] },
        { questionId: "note", optionIds: [], otherText: "ocean" },
      ],
    });
  });

  it("guards IME and editing, selects 1–3 and focuses Other on 4", () => {
    const { onAnswer } = setup(questions);
    const radios = screen.getAllByRole("radio");
    fireEvent.keyDown(radios[0], { key: "1", isComposing: true });
    expect(radios[0]).not.toBeChecked();
    for (const key of ["1", "2", "3", "4"]) {
      fireEvent.keyDown(radios[0], { key });
      expect(radios[Number(key) - 1]).toBeChecked();
    }
    const input = screen.getByRole("textbox");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "indigo" } });
    fireEvent.keyDown(input, { key: "1" });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true, isComposing: true });
    expect(onAnswer).not.toHaveBeenCalled();
    expect(radios[0]).not.toBeChecked();
    fireEvent.click(radios[1]);
    expect(screen.queryByRole("textbox")).toBeNull();
    click(/Submit/);
    expect(onAnswer).toHaveBeenCalledWith("p", ["blue"], undefined, expect.anything());
  });

  it("combines multiple choices and a custom answer", () => {
    const { onAnswer } = setup({ ...questions, questions: [{ ...first, selection: "multiple" }] });
    const boxes = screen.getAllByRole("checkbox");
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[2]);
    fireEvent.click(boxes[3]);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "white" } });
    click(/Submit/);
    expect(onAnswer).toHaveBeenCalledWith(
      "p",
      ["red", "green"],
      "white",
      expect.objectContaining({
        answers: [expect.objectContaining({ optionIds: ["red", "green"], otherText: "white" })],
      }),
    );
  });

  it("masks secrets, preserves whitespace and clears on revision change", () => {
    const interaction = { ...questions, questions: [{ ...first, isSecret: true }] };
    const { onAnswer, props, rerender } = setup(interaction);
    const input = screen.getByLabelText("Color?");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.change(input, { target: { value: "  " } });
    click("Show");
    expect(input).toHaveAttribute("type", "text");
    click(/Submit/);
    expect(onAnswer).toHaveBeenCalledWith("p", [], "  ", expect.anything());
    rerender(
      <ChatInteractionDock {...props} prompt={{ ...props.prompt, interaction: { ...interaction, revision: 2 } }} />,
    );
    expect(screen.getByLabelText("Color?")).toHaveValue("");
  });

  it("renders file diffs before approval and attaches feedback directly to rejection", () => {
    const { root, onAnswer } = setup({
      ...base,
      kind: "permission",
      category: "fileChange",
      decisions,
      diffs: [
        { path: "a.ts", unifiedDiff: "@@ -1 +1 @@\n-before\n+after" },
        { path: "b.ts", oldText: "old", newText: "new", truncated: true },
      ],
    });
    expect(screen.getByLabelText("Diff · a.ts")).toHaveTextContent("+after");
    fireEvent.click(screen.getByText("b.ts"));
    expect(screen.getByLabelText("Diff · b.ts")).toHaveTextContent("-old");
    act(() => root.focus());
    expect(button("Reject")).toHaveFocus();
    expect(fireEvent.keyDown(button(/Allow/), { key: "Enter" })).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep a.ts" } });
    click("Reject");
    expect(onAnswer).toHaveBeenCalledWith("p", ["deny"], "Keep a.ts", {
      kind: "permission",
      decisionId: "deny",
      comment: "Keep a.ts",
    });
  });

  it("shows command scope, warnings, MCP details and requires a reason", () => {
    const { onAnswer } = setup(
      {
        ...base,
        kind: "permission",
        category: "command",
        command: { display: "git fetch", cwd: "/repo", networkHost: "example.org", extraPermissions: ["write"] },
        permissionsSummary: [{ scope: "read", entries: ["/repo/src"] }],
        mcpServer: "repo",
        mcpTool: "fetch",
        decisions: [{ ...decisions[0], comment: "required" }, decisions[1]],
      },
      { language: "zh-CN" },
    );
    for (const label of ["git fetch", "/repo", /example.org/, /repo \/ fetch/, "/repo/src", "仅此次"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(button("Reject")).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "请修改" } });
    click("Reject");
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("opens a plan and scopes the review shortcut to this card", () => {
    const onOpenFile = vi.fn();
    const { onAnswer } = setup(review, { onOpenFile, language: "zh-CN" });
    click("plan.md");
    expect(onOpenFile).toHaveBeenCalledWith("/tmp/plan.md");
    expect(screen.getByText("Summary").tagName).toBe("STRONG");
    expect(screen.getByText("拟执行")).toBeVisible();
    expect(button("继续 ⌘↵")).toBeEnabled();
    fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
    const field = screen.getByRole("textbox");
    fireEvent.keyDown(field, { key: "Enter", metaKey: true, isComposing: true });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });
    expect(onAnswer).toHaveBeenCalledWith(
      "p",
      ["go"],
      undefined,
      expect.objectContaining({ kind: "review", decisionId: "go", artifactRevision: "v3" }),
    );
  });

  it("submits review edits with the revision", () => {
    const { onAnswer } = setup(review);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Add QA" } });
    click("Request changes");
    expect(onAnswer).toHaveBeenCalledWith("p", ["edit"], "Add QA", {
      kind: "review",
      decisionId: "edit",
      artifactRevision: "v3",
      comment: "Add QA",
    });
  });

  it("normalizes V1 and preserves the draft across collapse and activity focus", () => {
    const { root, onAnswer } = setup(undefined, {
      pendingCount: 2,
      language: "zh-CN",
      prompt: { id: "old", title: "选择", kind: "question", options: first.options, multiSelect: true },
    });
    fireEvent.click(screen.getByText("Blue"));
    click("折叠");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("还有 1 个待处理")).toBeVisible();
    click("展开");
    expect(screen.getByRole("checkbox", { name: "Blue" })).toBeChecked();
    click("折叠");
    act(() => root.focus());
    expect(screen.getAllByRole("checkbox")[0]).toHaveFocus();
    click(/提交/);
    expect(onAnswer).toHaveBeenCalledWith("old", ["blue"], undefined, expect.anything());
  });

  it("counts only the prompts waiting behind this one", () => {
    const { props, rerender } = setup(questions, { pendingCount: 1, language: "zh-CN" });
    expect(screen.queryByText(/待处理/)).toBeNull();
    rerender(<ChatInteractionDock {...props} pendingCount={3} />);
    expect(screen.getByText("还有 2 个待处理")).toBeVisible();
  });

  it("tags a question only with a short header that adds something", () => {
    const question = "【测试 1A】当前聊天模式下，这个单选弹窗表现正常吗？";
    const long = "发布窗口只有今晚，回滚脚本已经准备好，需要先确认目标环境";
    const { container, props, rerender } = setup(questions);
    const show = (header: string) =>
      rerender(
        <ChatInteractionDock
          {...props}
          prompt={{
            ...props.prompt,
            id: header,
            interaction: { ...questions, questions: [{ ...first, question, header }] },
          }}
        />,
      );
    for (const header of [question, "当前聊天模式下", "【测试 1A】当前聊天…", long]) {
      show(header);
      expect(container.querySelector(".ci-title")).toHaveTextContent(question);
      expect(container.querySelector(".ci-title .ci-tag")).toBeNull();
    }
    // Too long for a tag, yet not a repeat, so it reads as text above the choices.
    expect(screen.getByText(long)).toBeVisible();
    show("部署");
    expect(container.querySelector(".ci-title .ci-tag")).toHaveTextContent("部署");
  });

  it("orders the head as pager, fold and close", () => {
    setup({ ...questions, questions: [first, { ...first, id: "second" }] }, { pendingCount: 2 });
    expect(
      screen
        .getAllByRole("button")
        .slice(0, 4)
        .map((node) => node.getAttribute("aria-label")),
    ).toEqual(["Previous", "Next", "Collapse", "Decline"]);
  });

  it.each([
    ["single", "radio"],
    ["multiple", "checkbox"],
  ] as const)("draws %s choices as numbered chips over real controls", (selection, role) => {
    setup({ ...questions, questions: [{ ...first, selection }] });
    const inputs = screen.getAllByRole(role);
    expect(inputs.map((input) => input.nextElementSibling?.textContent)).toEqual(["1", "2", "3", "4"]);
    for (const input of inputs) expect(input).toHaveClass("ci-sr-only");
    const css = readFileSync(new FileURL("./chat-interaction.css", import.meta.url), "utf8");
    expect(/^\.ci-sr-only \{([^}]+)\}/mu.exec(css)?.[1]).not.toMatch(/display|visibility|opacity/u);
  });

  it("dims the primary button until the answer is complete, and still explains what is missing", () => {
    const { onAnswer } = setup(questions);
    const submit = button(/Submit/);
    expect(submit).toHaveAttribute("data-blocked");
    fireEvent.click(submit);
    expect(screen.getByRole("alert")).toHaveTextContent("Select at least 1");
    fireEvent.click(screen.getByRole("radio", { name: /Other/ }));
    expect(submit).toHaveAttribute("data-blocked");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "teal" } });
    expect(submit).not.toHaveAttribute("data-blocked");
    fireEvent.click(submit);
    expect(onAnswer).toHaveBeenCalledWith("p", [], "teal", expect.anything());
  });

  it("leads with the narrowest approval and never prints the command twice", () => {
    const { container, root } = setup({
      ...base,
      kind: "permission",
      category: "command",
      command: { display: "git fetch\n\ngit log", cwd: "/repo", reason: "Sync first" },
      detail: "git fetch\n\ngit log\n\n目录：/repo\n\nSync first\n\nSent back by auto review",
      decisions: [
        { id: "yes", label: "Allow", effect: "allow", scope: "once", comment: "none" },
        { id: "all", label: "Allow for this session", effect: "allow", scope: "session", comment: "none" },
        { id: "no", label: "Reject", effect: "deny", scope: "once", comment: "optional" },
      ],
    });
    expect([...container.querySelectorAll(".ci-actions button")].map((node) => node.textContent)).toEqual([
      "Reject",
      "Allow for this session",
      "Allow Once",
    ]);
    expect(container.querySelectorAll(".ci-primary")).toHaveLength(1);
    expect(button("Allow Once")).toHaveClass("ci-primary");
    expect(root.textContent?.match(/git fetch/g)).toHaveLength(1);
    expect(screen.getByText("Sent back by auto review")).toBeVisible();
    act(() => root.focus());
    expect(screen.getByRole("textbox")).toHaveFocus();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fetch only" } });
    expect(button("Reject")).toHaveAttribute("data-noted");
    expect(button("Allow Once")).not.toHaveAttribute("data-noted");
  });

  it("keeps the truncation notice beside the buttons, outside what scrolls", () => {
    setup({ ...base, kind: "permission", decisions, truncated: true });
    expect(screen.getByRole("alert")).toHaveTextContent("Check the full request before approving.");
    expect(screen.getByRole("alert").closest(".ci-body")).toBeNull();
  });

  it("fills no approval when the Agent defaults to refusing", () => {
    const { container } = setup({ ...base, kind: "permission", decisions });
    expect(container.querySelector(".ci-primary")).toBeNull();
    expect(container.querySelector(".ci-actions button:last-child")).toBe(button("Reject"));
  });

  it("offers the terminal for a V1 prompt with no supported input", () => {
    const onOpenTerminal = vi.fn();
    setup(undefined, { onOpenTerminal });
    click("Open terminal");
    expect(onOpenTerminal).toHaveBeenCalledOnce();
  });

  it("restores controls and keeps choices after a failed submission", async () => {
    const { onAnswer } = setup(questions);
    onAnswer.mockRejectedValueOnce(new Error("Offline"));
    fireEvent.click(screen.getByText("Blue"));
    click(/Submit/);
    expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
    expect(screen.getByRole("radio", { name: "Blue" })).toBeChecked();
    click(/Submit/);
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("auto-advances non-last single-choice questions after 200ms, cancels on manual navigation/unmount, and never auto-submits the last question", () => {
    vi.useFakeTimers();
    const { onAnswer, unmount } = setup({
      ...questions,
      questions: [first, { ...first, id: "second", question: "Size?" }],
    });

    // Picking a single-choice option on page 1 auto-advances after 200ms.
    fireEvent.click(screen.getByText("Red"));
    expect(screen.getByText("Color?")).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByText("Size?")).toBeVisible();

    // Picking an option on the LAST question NEVER auto-submits!
    fireEvent.click(screen.getByText("Blue"));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onAnswer).not.toHaveBeenCalled();

    // Navigating back and clicking a choice, then clicking Previous/Other before 200ms cancels the timer cleanly.
    click("Previous");
    fireEvent.click(screen.getByText("Green"));
    fireEvent.click(screen.getByRole("radio", { name: /Other/ }));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByText("Color?")).toBeVisible();
    unmount();
  });

  it("clamps long option descriptions with hover title and expands/collapses without selecting the option", () => {
    const longDesc =
      "This is a very detailed option explanation that exceeds ninety characters so the user can expand or collapse it cleanly without selecting the choice.";
    setup({
      ...questions,
      questions: [
        {
          ...first,
          options: [
            { id: "long", label: "Detailed option", description: longDesc },
            { id: "short", label: "Short" },
          ],
        },
      ],
    });
    const descEl = screen.getByTitle(longDesc);
    expect(descEl).toHaveClass("ci-description--clamped");
    const moreBtn = screen.getByRole("button", { name: "More" });
    fireEvent.click(moreBtn);
    expect(descEl).not.toHaveClass("ci-description--clamped");
    expect(screen.getByRole("button", { name: "Less" })).toBeVisible();
    // Clicking More must NOT select the option.
    expect(screen.getByRole("radio", { name: /Detailed option/ })).not.toBeChecked();
  });

  it("enables voice dictation in Other custom answers for non-secret questions and strictly hides it for secret questions", () => {
    let emitFinal: ((text: string) => void) | undefined;
    const dictationAdapter: DictationAdapter = {
      supported: true,
      start: vi.fn(({ onFinal }) => {
        emitFinal = onFinal;
        return { stop: vi.fn() };
      }),
    };

    const { rerender, props } = setup(questions, { dictationAdapter });
    fireEvent.click(screen.getByRole("radio", { name: /Other/ }));
    const dictateBtn = screen.getByRole("button", { name: "Voice dictation" });
    fireEvent.click(dictateBtn);
    act(() => {
      emitFinal?.("spoken answer");
    });
    expect(screen.getByRole("textbox")).toHaveValue("spoken answer");

    // Secret question MUST NOT render dictation button!
    rerender(
      <ChatInteractionDock
        {...props}
        prompt={{
          ...props.prompt,
          id: "secret-p",
          interaction: { ...questions, id: "secret-i", questions: [{ ...first, isSecret: true }] },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Voice dictation" })).toBeNull();
  });

  it("moves focus cleanly to the summary button when Escape collapses the focused body", () => {
    const { root } = setup(questions);
    act(() => root.focus());
    const radio = screen.getByRole("radio", { name: /Red/ });
    expect(radio).toHaveFocus();
    fireEvent.keyDown(radio, { key: "Escape" });
    const summary = root.querySelector<HTMLButtonElement>(".ci-summary");
    expect(summary).toBeVisible();
    expect(summary).toHaveFocus();
  });

  it("marks the clicked permission button as pending while dimming peers and deduplicates English Directory lines", async () => {
    let rejectSubmit!: (reason: Error) => void;
    const onAnswer = vi.fn<ChatInteractionDockProps["onAnswer"]>(
      () =>
        new Promise<void>((_, reject) => {
          rejectSubmit = reject;
        }),
    );
    const { container } = setup(
      {
        ...base,
        kind: "permission",
        category: "command",
        command: { display: "npm test", cwd: "/workspace/app" },
        detail: "npm test\n\nDirectory: /workspace/app\n\nAdditional context",
        decisions: [
          { id: "yes", label: "Allow", effect: "allow", scope: "once", comment: "none" },
          { id: "no", label: "Reject", effect: "deny", scope: "once", comment: "none" },
        ],
      },
      { onAnswer },
    );

    // English "Directory: /workspace/app" is deduplicated from detail.
    expect(screen.queryByText(/Directory: \/workspace\/app/)).toBeNull();
    expect(screen.getByText("Additional context")).toBeVisible();

    const allowBtn = button("Allow Once");
    const rejectBtn = button("Reject");
    fireEvent.click(allowBtn);
    expect(allowBtn).toHaveAttribute("data-pending", "true");
    expect(allowBtn).toHaveAttribute("aria-busy", "true");
    expect(allowBtn.querySelector(".ci-pending-spinner")).toBeTruthy();
    expect(rejectBtn).toHaveAttribute("data-dimmed", "true");
    expect(container.querySelectorAll("[data-pending]")).toHaveLength(1);

    await act(async () => rejectSubmit(new Error("Timed out")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Timed out");
    expect(allowBtn).not.toHaveAttribute("data-pending");
    expect(rejectBtn).not.toHaveAttribute("data-dimmed");
  });

  it("exposes data-chat=card and suppresses persistent/always-allow options for destructive commands (A10)", () => {
    const permDecisions = [
      { id: "deny", label: "拒绝", effect: "deny" as const, comment: "none" as const },
      { id: "once", label: "允许一次", effect: "allow" as const, scope: "once" as const, comment: "none" as const },
      {
        id: "always",
        label: "始终允许",
        effect: "allow" as const,
        scope: "persistent" as const,
        comment: "none" as const,
      },
    ];
    const { root, rerender, props } = setup(
      {
        ...base,
        kind: "permission",
        category: "command",
        command: { display: "rm -rf ./dist && git push --force origin main" },
        decisions: permDecisions,
      },
      { language: "zh-CN" },
    );

    expect(root).toHaveAttribute("data-chat", "card");
    expect(screen.getByRole("button", { name: "拒绝" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "允许一次" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /始终允许/ })).toBeNull();

    // Safe command keeps the persistent/always-allow option.
    rerender(
      <ChatInteractionDock
        {...props}
        prompt={{
          ...props.prompt,
          id: "safe-p",
          interaction: {
            ...base,
            id: "safe-i",
            kind: "permission",
            category: "command",
            command: { display: "npm test" },
            decisions: permDecisions,
          },
        }}
      />,
    );
    expect(screen.getByRole("button", { name: /始终允许/ })).toBeInTheDocument();
  });

  it("guards Escape collapse and text-answer Enter while IME keyCode 229 is active (F22)", () => {
    const { root, onAnswer } = setup({
      ...questions,
      questions: [{ ...first, selection: "text", options: [] }],
    });
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "测试" } });
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, keyCode: 229 });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Escape", keyCode: 229 });
    expect(root).not.toHaveAttribute("data-collapsed");
  });
});
