import { describe, expect, it } from "vitest";
import { defaultCoreSettings } from "../../shared/execution-contracts";
import {
  assignPrompt, chatPrompt, contextRequest, decisionPrompt, directPrompt, judgePrompt,
  leadPrompt, planPrompt, resumeRequest, reviewPrompt, type BrainContext,
} from "./BotBrain";
import { inspectionPrompt, parseVerdict } from "./ConclusionInspector";
import { parseReview, reviewPrompt as crossReviewPrompt } from "./CrossReviewer";

describe("execution prompt language", () => {
  const recent = [
    { from: "User", text: "Please check the logs.", attachments: "X".repeat(40_001) },
    { from: "User", text: "A".repeat(12_001), attachments: "X".repeat(40_001) },
  ];
  const memory = {
    notes: [{ id: "m1", text: "Use the test runner.", topic: "Workflow" }],
    omitted: 2,
    skills: [{ name: "checks", description: "Run tests." }],
    journal: ["Finished setup."],
    soul: "Review carefully.",
    save: () => {},
  };
  const bot = { botName: "Reviewer", responsibility: "Review changes" };
  const item = { id: "item", title: "Inspect logs", instruction: "Read the logs.", acceptance: [], state: "running" as const };
  const spec = "Fix required findings.";
  const context: BrainContext = {
    ...bot, goal: "Review PR 2", target: "session", acceptance: [{ command: "npm test", description: "Run tests" }],
    history: [{ note: "Ready", instruction: "Run the check.", reply: "Passed." }],
    memory, workflow: "pr_review", reviewSpec: spec, plan: "Check the head.",
    dispatchRules: "Ask before publishing.", contextReport: "Ready.", attachments: ["Logs attached."],
    workItems: [item], currentWorkItemId: item.id,
  };

  it.each(["en", "zh-CN"] as const)("uses %s throughout app-authored prompts and fallback verdicts", (language) => {
    const prefix = { ...bot, language };
    const chat = { ...prefix, recent, memory };
    const work = { ...context, language };
    const prompts = [
      contextRequest(context.goal, language),
      resumeRequest(language),
      chatPrompt(chat),
      chatPrompt(chat, "text"),
      directPrompt({ ...chat, workspace: "/project" }),
      directPrompt({ ...chat, role: "member", workspace: "" }),
      leadPrompt({ ...chat, members: [{ name: "Alex", responsibility: "", agent: "Codex" }], workspace: "/project",
        openAttempts: ["Alex: complete"], board: ["Alex: inspect logs"], dispatchRules: "Ask before publishing.", autoMode: true }),
      assignPrompt({ ...prefix, members: [{ name: "Alex", responsibility: "" }], sessions: [{ label: "test", detail: "Codex" }], goal: "Inspect logs" }),
      judgePrompt({ ...prefix, member: "Alex", task: "Inspect logs", result: "No errors." }),
      planPrompt(work, "Check locally."),
      ...(["turn_end", "interrupted", "user_answer", "verification_failed"] as const).map((kind) =>
        decisionPrompt(work, { kind, text: "Check the result.", attachments: "See attached logs." })),
      reviewPrompt({ ...prefix, task: "Review PR 2", action: "git status", cwd: "/project", gitStatus: "" },
        { environment: [], allow: [], soft_deny: [], hard_deny: [] }),
      crossReviewPrompt({ language, spec: defaultCoreSettings.reviewSpec, goal: "Fix issue", author: "Codex", claim: "Fixed.", base: "abc", plan: "Run tests" }),
      crossReviewPrompt({ language, goal: "Fix issue", author: "Codex", claim: "Fixed." }),
      inspectionPrompt({ language, goal: "Review", claim: "No errors.", item }),
      parseReview("", language).findings,
      parseVerdict("", language).evidence,
    ];

    for (const prompt of prompts) {
      if (language === "en") {
        expect(prompt).not.toMatch(/[\p{Script=Han}，。；、【】（）]/u);
      } else {
        expect(prompt).toMatch(/\p{Script=Han}/u);
      }
    }
    expect(chatPrompt(chat)).toContain(language === "en" ? "in English" : "都用中文");
  });

  it("preserves user-provided Chinese text when the app language is English", () => {
    expect(chatPrompt({ ...bot, language: "en", recent: [{ from: "User", text: "用户自己的内容" }] }))
      .toContain("User: 用户自己的内容");
  });
});
