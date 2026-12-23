// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultGitActionsSettings, gitActionChannels, type GitActionsSettings } from "../../../shared/git-actions";
import { gitActionsSettingsChangedEvent } from "../workbench/git-actions/git-actions-client";
import { GitSettingsPage } from "./GitSettingsPage";

afterEach(() => cleanup());

describe("设置 › Git", () => {
  it("shows Orca's defaults and saves each choice, announcing it to an open Git sidebar", async () => {
    const saved: GitActionsSettings[] = [];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === gitActionChannels.settingsGet) return defaultGitActionsSettings();
      if (channel === gitActionChannels.settingsSet) {
        saved.push(payload as GitActionsSettings);
        return payload;
      }
      return undefined;
    });
    const announced = vi.fn();
    window.addEventListener(gitActionsSettingsChangedEvent, announced);
    render(<GitSettingsPage language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByRole("switch", { name: "显示 AI 操作" })).toBeChecked();
    const commitAgent = screen.getByRole("radiogroup", { name: "提交信息 · Agent" });
    expect(commitAgent.querySelector("[aria-checked='true']")).toHaveTextContent("Claude Code");
    expect(screen.getByRole("textbox", { name: "Claude Code · 模型" })).toHaveValue("sonnet");

    fireEvent.click(within(commitAgent).getByRole("radio", { name: "Codex" }));
    await waitFor(() => expect(saved.at(-1)?.actions.commitMessage.agent).toBe("codex"));
    await waitFor(() => expect(announced).toHaveBeenCalled());

    const template = screen.getByRole("textbox", { name: "修复失败的检查 · 命令模板" });
    fireEvent.change(template, { target: { value: "请先读 CONTRIBUTING.md。\n{basePrompt}" } });
    expect(saved.at(-1)?.actions.fixChecks.commandInputTemplate).toBe("{basePrompt}");
    fireEvent.blur(template);
    await waitFor(() => expect(saved.at(-1)?.actions.fixChecks.commandInputTemplate).toBe("请先读 CONTRIBUTING.md。\n{basePrompt}"));
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(saved.at(-1)?.actions.fixChecks.commandInputTemplate).toBe("{basePrompt}"));

    fireEvent.click(screen.getByRole("switch", { name: "默认创建草稿" }));
    await waitFor(() => expect(saved.at(-1)?.prCreationDefaults.draft).toBe(true));
    fireEvent.click(screen.getByRole("switch", { name: "显示 AI 操作" }));
    await waitFor(() => expect(saved.at(-1)?.enabled).toBe(false));
    expect(screen.queryByText("动作配方")).toBeNull();
    window.removeEventListener(gitActionsSettingsChangedEvent, announced);
  });

  it("says when a save failed", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === gitActionChannels.settingsGet) return defaultGitActionsSettings();
      throw new Error("Error invoking remote method 'git-actions:settings-set': Error: disk full");
    });
    render(<GitSettingsPage language="en" invoke={invoke as never} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Draft by default" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save: disk full");
  });
});
