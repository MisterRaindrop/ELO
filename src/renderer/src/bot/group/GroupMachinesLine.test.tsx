// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BotConversationRecord, BotRecord } from "../../../../shared/bot-contracts";
import type { BotComputerPin } from "../../../../shared/bot-package";
import { GroupMachinesLine, memberMachines } from "./GroupMachinesLine";
import { GroupMembersDialog } from "./GroupMembersDialog";

afterEach(cleanup);

const bot = (id: string, name: string): BotRecord => ({ id, name, avatar: "fox", avatarKind: "animal", responsibility: `${name}的职责`, environment: "", createdAt: "", updatedAt: "" });
const members = [bot("a", "甲"), bot("b", "乙"), bot("c", "丙")];
const pins = (entries: Array<[string, string]>): ReadonlyMap<string, BotComputerPin> => new Map(entries.map(([botId, label]) => [botId, { botId, hostId: label, label }]));

describe("where a group room's members work", () => {
  it("groups members by machine, those without one last", () => {
    expect(memberMachines(members, pins([["a", "GPU 机"], ["c", "本机"]]))).toEqual([
      { label: "GPU 机", names: ["甲"] }, { label: "本机", names: ["丙"] }, { label: "跟随工作区", names: ["乙"] },
    ]);
  });

  it("shows the line only once a member has a computer of its own", () => {
    const { rerender } = render(<GroupMachinesLine members={members} pins={pins([])} />);
    expect(screen.queryByRole("note", { name: "成员在哪干活" })).toBeNull();
    rerender(<GroupMachinesLine members={members} pins={pins([["a", "GPU 机"]])} />);
    expect(screen.getByRole("note", { name: "成员在哪干活" })).toHaveTextContent("GPU 机甲跟随工作区乙、丙");
  });

  it("says in the members dialog where each Bot with a computer works", () => {
    const conversation = { id: "g", kind: "group", name: "协作", memberIds: ["a", "b"], leadLevel: "auto" } as unknown as BotConversationRecord;
    render(<GroupMembersDialog conversation={conversation} bots={members} machines={pins([["a", "GPU 机"]])} onCancel={() => undefined} onSave={() => undefined} />);
    expect(screen.getByText("甲的职责 · 在GPU 机上干活")).toBeInTheDocument();
    expect(screen.getByText("乙的职责")).toBeInTheDocument();
  });
});
