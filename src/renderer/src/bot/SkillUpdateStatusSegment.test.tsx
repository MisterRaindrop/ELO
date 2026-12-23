// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botCoreChannels } from "../../../shared/bot-core-contracts";
import {
  botSkillUpdateChannels, type BotSkillUpdateConflict, type BotSkillUpdateSnapshot,
} from "../../../shared/bot-skill-updates";
import { BotSkillsPanel } from "./BotSkillsPanel";
import type { BotClient } from "./bot-client";
import { SkillUpdateStatusSegment } from "./SkillUpdateStatusSegment";

const conflict: BotSkillUpdateConflict = {
  botId: "bot-1", botName: "小狐", skillName: "status-brief", currentText: "我的修改", bundledText: "内置新版",
  currentSha256: "a".repeat(64), bundledSha256: "b".repeat(64),
};
const otherConflict: BotSkillUpdateConflict = { ...conflict, botId: "bot-2", botName: "小熊", skillName: "issue-triage" };
const state = (...conflicts: BotSkillUpdateConflict[]): BotSkillUpdateSnapshot => ({ autoUpdatedCount: 0, conflicts });

afterEach(cleanup);

describe("SkillUpdateStatusSegment", () => {
  it("stays hidden when there are no conflicts and shows the latest pushed snapshot", async () => {
    let publish: ((next: BotSkillUpdateSnapshot) => void) | undefined;
    const off = vi.fn();
    const subscribe = (listener: typeof publish) => { publish = listener; return off; };
    const invoke = vi.fn(async () => state());
    const { unmount } = render(<SkillUpdateStatusSegment client={{ invoke: invoke as BotClient["invoke"] }} subscribe={subscribe} />);
    await act(async () => undefined);
    expect(screen.queryByRole("button")).toBeNull();
    expect(invoke).toHaveBeenCalledWith(botSkillUpdateChannels.getState);
    act(() => publish?.(state(conflict)));
    expect(screen.getByRole("button", { name: "1 个 Skill 有更新" })).toBeTruthy();
    unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it("resolves conflicts with both version hashes and removes the segment when all are resolved", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === botSkillUpdateChannels.getState) return state(conflict, otherConflict);
      if (channel === botSkillUpdateChannels.backupAndUpdate) return state(otherConflict);
      return state();
    });
    render(<SkillUpdateStatusSegment client={{ invoke: invoke as BotClient["invoke"] }} />);
    fireEvent.click(await screen.findByRole("button", { name: "2 个 Skill 有更新" }));
    const dialog = screen.getByRole("dialog", { name: "内置 Skill 更新" });
    const [first, second] = within(dialog).getAllByRole("listitem");
    expect(within(first).getByText("小狐")).toBeTruthy();
    expect(within(first).getByText("status-brief")).toBeTruthy();
    expect(within(second).getByText("小熊")).toBeTruthy();
    fireEvent.click(within(first).getByRole("button", { name: "备份并更新" }));
    await screen.findByRole("button", { name: "1 个 Skill 有更新" });
    expect(invoke).toHaveBeenCalledWith(botSkillUpdateChannels.backupAndUpdate, {
      botId: conflict.botId, skillName: conflict.skillName, expectedCurrentSha256: conflict.currentSha256,
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button")).toBeNull();
    expect(invoke).toHaveBeenCalledWith(botSkillUpdateChannels.ignoreConflict, {
      botId: otherConflict.botId, skillName: otherConflict.skillName, bundledSha256: otherConflict.bundledSha256,
    });
  });

  it("reports a stale version and closes on Escape", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === botSkillUpdateChannels.getState) return state(conflict);
      throw new Error("技能版本冲突，请刷新");
    });
    render(<SkillUpdateStatusSegment client={{ invoke: invoke as BotClient["invoke"] }} />);
    const trigger = await screen.findByRole("button", { name: "1 个 Skill 有更新" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "备份并更新" }));
    expect((await screen.findByRole("alert")).textContent).toContain("技能版本冲突");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("BotSkillsPanel skill updates", () => {
  it("shows only this Bot's conflict, previews both versions and saves edits with the opened hash", async () => {
    const invoke = vi.fn(async (channel: string) => {
      switch (channel) {
        case botCoreChannels.skills:
          return { folder: "/skills", skills: [{ name: conflict.skillName, description: "描述" }] };
        case botCoreChannels.skillRead:
          return { name: conflict.skillName, text: conflict.currentText, sha256: conflict.currentSha256 };
        case botSkillUpdateChannels.getState:
          return state(conflict, otherConflict);
        case botSkillUpdateChannels.ignoreConflict:
          return state(otherConflict);
        case botCoreChannels.skillSave:
          throw new Error("技能版本冲突，请重新打开技能");
        default:
          throw new Error(`Unexpected channel ${channel}`);
      }
    });
    const client = { invoke, onChanged: () => () => undefined } as unknown as BotClient;
    render(<BotSkillsPanel client={client} botId={conflict.botId} />);
    const preview = await screen.findByText("有内置更新");
    expect(screen.getAllByText("有内置更新")).toHaveLength(1);
    fireEvent.click(preview);
    expect(screen.getByText(conflict.currentText)).toBeTruthy();
    expect(screen.getByText(conflict.bundledText)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保留我的版本" }));
    await waitFor(() => expect(screen.queryByText("有内置更新")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(botSkillUpdateChannels.ignoreConflict, {
      botId: conflict.botId, skillName: conflict.skillName, bundledSha256: conflict.bundledSha256,
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑：status-brief" }));
    const editor = await screen.findByRole("textbox", { name: "SKILL.md 内容" });
    fireEvent.change(editor, { target: { value: "新草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toContain("技能版本冲突");
    expect(invoke).toHaveBeenCalledWith(botCoreChannels.skillSave, {
      botId: conflict.botId, previousName: conflict.skillName, name: conflict.skillName,
      text: "新草稿", expectedSha256: conflict.currentSha256,
    });
    expect((editor as HTMLTextAreaElement).value).toBe("新草稿");
  });
});
