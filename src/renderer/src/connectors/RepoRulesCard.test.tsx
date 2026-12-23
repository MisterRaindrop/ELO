// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REPO_RULE_TRIGGER_LABELS, type RepoRuleRecord } from "../../../shared/repo-rules";
import { RepoRulesCard, type RepoRulesCardProps } from "./RepoRulesCard";

afterEach(cleanup);
const rule = (extra: Partial<RepoRuleRecord> = {}): RepoRuleRecord => ({
  id: "r1", botId: "b1", conversationId: "work", source: "github", host: "github.com", repo: "acme/app",
  triggers: ["pr_opened", "ci_failed"], enabled: true, autoReply: false,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...extra,
});
function props(extra: Partial<RepoRulesCardProps> = {}) {
  return { botId: "b1", rules: [rule()], githubConnected: true, gitlabHosts: ["code.example.com"],
    onSave: vi.fn(async (_draft: unknown) => undefined), onDelete: vi.fn(async (_id: string) => undefined), onRunNow: vi.fn(async (_id: string) => undefined), ...extra };
}

describe("RepoRulesCard", () => {
  it("shows only this Bot's rules, triggers, connection status and last failure", () => {
    render(<RepoRulesCard {...props({ rules: [rule({ targetBranch: "main", lastCheckedAt: "2026-12-01T00:00:00Z", lastError: "GitHub 403" }), rule({ id: "other", botId: "b2", repo: "private/other" })] })} />);
    expect(screen.getByRole("region", { name: "仓库规则" })).toBeInTheDocument();
    expect(screen.getByText("GitHub · 已连接")).toBeInTheDocument();
    expect(screen.getByText("acme/app")).toBeInTheDocument();
    expect(screen.getByText(/github.com → main/u)).toBeInTheDocument();
    expect(screen.getByText(REPO_RULE_TRIGGER_LABELS.ci_failed)).toBeInTheDocument();
    expect(screen.getByText("GitHub 403")).toBeInTheDocument();
    expect(screen.queryByText("private/other")).toBeNull();
  });

  it("creates a normalized GitLab nested-group rule with every trigger, a branch and autoReply", async () => {
    const p = props({ rules: [], gitlabHosts: ["https://code.example.com:8443/gitlab"] });
    render(<RepoRulesCard {...p} />);
    expect(screen.getByText(/还没有仓库规则/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "添加规则" }));
    const form = screen.getByRole("form", { name: "添加仓库规则" });
    fireEvent.change(within(form).getByLabelText("来源"), { target: { value: "gitlab" } });
    expect(within(form).getByLabelText("主机")).toHaveValue("code.example.com:8443");
    fireEvent.change(within(form).getByLabelText("仓库路径"), { target: { value: " https://code.example.com:8443/group/sub/app.git " } });
    fireEvent.change(within(form).getByLabelText("目标分支（可选）"), { target: { value: " release/v2 " } });
    fireEvent.click(within(form).getByRole("switch", { name: "自动回复到 PR / MR" }));
    for (const name of [REPO_RULE_TRIGGER_LABELS.review_requested, REPO_RULE_TRIGGER_LABELS.head_updated, REPO_RULE_TRIGGER_LABELS.mention]) fireEvent.click(within(form).getByRole("checkbox", { name }));
    fireEvent.click(within(form).getByRole("button", { name: "保存规则" }));
    await waitFor(() => expect(p.onSave).toHaveBeenCalledWith({ botId: "b1", source: "gitlab", host: "code.example.com:8443", repo: "group/sub/app", targetBranch: "release/v2", triggers: ["pr_opened", "ci_failed", "review_requested", "head_updated", "mention"], autoReply: true, enabled: true }));
    expect(await screen.findByRole("status")).toHaveTextContent("仓库规则已保存");
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("describes the selected forge's required reply setting while autoReply is enabled", () => {
    render(<RepoRulesCard {...props({ rules: [rule({ autoReply: true })] })} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const toggle = screen.getByRole("switch", { name: "自动回复到 PR / MR" });
    expect(toggle).toHaveAccessibleDescription(/上方.*GitHub.*把回复发回 PR/u);
    fireEvent.change(screen.getByLabelText("来源"), { target: { value: "gitlab" } });
    expect(toggle).toHaveAccessibleDescription(/上方.*GitLab.*把回复发回 MR/u);
    fireEvent.click(toggle);
    expect(toggle).not.toHaveAccessibleDescription();
    expect(screen.queryByText(/把回复发回/u)).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleDescription(/GitLab.*把回复发回 MR/u);
  });

  it("edits without losing the rule ID or conversation and supports cancel", async () => {
    const p = props(); render(<RepoRulesCard {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const form = screen.getByRole("form", { name: "编辑仓库规则" });
    expect(within(form).getByLabelText("仓库路径")).toHaveValue("acme/app");
    fireEvent.change(within(form).getByLabelText("目标分支（可选）"), { target: { value: "main" } });
    fireEvent.click(within(form).getByRole("switch", { name: "启用规则" }));
    fireEvent.click(within(form).getByRole("button", { name: "保存规则" }));
    await waitFor(() => expect(p.onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "r1", botId: "b1", conversationId: "work", targetBranch: "main", enabled: false })));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "添加规则" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("toggles, immediately checks and deletes using the correct rule ID", async () => {
    const p = props(); render(<RepoRulesCard {...p} />);
    fireEvent.click(screen.getByRole("switch", { name: "启用 acme/app" }));
    await waitFor(() => expect(p.onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "r1", enabled: false })));
    await waitFor(() => expect(screen.getByRole("button", { name: "立即检查" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "立即检查" }));
    await waitFor(() => expect(p.onRunNow).toHaveBeenCalledWith("r1"));
    await waitFor(() => expect(screen.getByRole("button", { name: "删除" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(p.onDelete).toHaveBeenCalledWith("r1"));
  });

  it("validates repo, host and triggers and allows saving before an account is connected", async () => {
    const p = props({ rules: [], githubConnected: false, gitlabHosts: [] }); render(<RepoRulesCard {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "添加规则" }));
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(screen.getByRole("alert")).toHaveTextContent("仓库路径");
    fireEvent.change(screen.getByLabelText("仓库路径"), { target: { value: "acme/app" } });
    fireEvent.change(screen.getByLabelText("主机"), { target: { value: "https://evil.com" } });
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(screen.getByRole("alert")).toHaveTextContent("主机名");
    fireEvent.change(screen.getByLabelText("主机"), { target: { value: "github.com" } });
    fireEvent.click(screen.getByRole("checkbox", { name: REPO_RULE_TRIGGER_LABELS.pr_opened }));
    fireEvent.click(screen.getByRole("checkbox", { name: REPO_RULE_TRIGGER_LABELS.ci_failed }));
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(screen.getByRole("alert")).toHaveTextContent("至少选择一个");
    expect(p.onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/此来源尚未连接/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: REPO_RULE_TRIGGER_LABELS.mention }));
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    await waitFor(() => expect(p.onSave).toHaveBeenCalledOnce());
  });

  it("keeps the editor on save failure and prevents duplicate in-flight actions", async () => {
    let reject!: (error: Error) => void;
    const onSave = vi.fn(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
    render(<RepoRulesCard {...props({ onSave })} />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.click(screen.getByRole("button", { name: "保存规则" }));
    expect(screen.getByRole("button", { name: "保存中…" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form"));
    expect(onSave).toHaveBeenCalledOnce();
    reject(new Error("无法保存规则"));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法保存规则");
    expect(screen.getByRole("form")).toBeInTheDocument();
  });

  it("shows run errors, disables manual checks on paused rules and resets drafts on Bot switch", async () => {
    const p = props({ onRunNow: vi.fn(async () => { throw new Error("CI unavailable"); }) });
    const view = render(<RepoRulesCard {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "立即检查" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("CI unavailable");
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    view.rerender(<RepoRulesCard {...p} botId="b2" rules={[rule({ botId: "b2", enabled: false })]} />);
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "立即检查" })).toBeDisabled();
  });

  it("renders clean English UI copy without Chinese leaks when language is en", () => {
    const { container } = render(
      <RepoRulesCard
        {...props({
          language: "en",
          rules: [rule({ targetBranch: "main", lastCheckedAt: "2026-12-01T00:00:00Z" })],
        })}
      />,
    );
    expect(screen.getByRole("region", { name: "Repository rules" })).toBeInTheDocument();
    expect(screen.getByText("GitHub · Connected")).toBeInTheDocument();
    expect(screen.getByText("CI check failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(screen.getByRole("form", { name: "Add repository rule" })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/u);
  });
});
