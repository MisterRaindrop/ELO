// A group room's line of where each member works, once any member has a computer of its own: members
// on the same machine share a chip, the rest work where the room's workspace is.
import type { BotRecord } from "../../../../shared/bot-contracts";
import type { BotComputerPin } from "../../../../shared/bot-package";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import "../sharing/bot-sharing.css";

export const FOLLOWS_WORKSPACE = "跟随工作区";
export const FOLLOWS_WORKSPACE_EN = "Follow workspace";

/** Each member's machine: its computer's name, or "跟随工作区" / "Follow workspace"; members on one machine share an entry. */
export function memberMachines(members: readonly Pick<BotRecord, "id" | "name">[], pins: ReadonlyMap<string, BotComputerPin>, language?: Language): Array<{ label: string; names: string[] }> {
  const follows = activeLanguage(language) === "en" ? FOLLOWS_WORKSPACE_EN : FOLLOWS_WORKSPACE;
  const groups = new Map<string, string[]>();
  for (const member of members) {
    const label = pins.get(member.id)?.label ?? follows;
    groups.set(label, [...(groups.get(label) ?? []), member.name]);
  }
  // In the members' order, those following the workspace last.
  const all = [...groups].map(([label, names]) => ({ label, names }));
  return [...all.filter((group) => group.label !== follows), ...all.filter((group) => group.label === follows)];
}

export function GroupMachinesLine({ members, pins, language }: { members: readonly Pick<BotRecord, "id" | "name">[]; pins: ReadonlyMap<string, BotComputerPin>; language?: Language }): React.JSX.Element | null {
  if (!members.some((member) => pins.has(member.id))) return null;
  const en = activeLanguage(language) === "en";
  const follows = en ? FOLLOWS_WORKSPACE_EN : FOLLOWS_WORKSPACE;
  return (
    <div className="bot-group-machines" role="note" aria-label={en ? "Where members work" : "成员在哪干活"}>
      {memberMachines(members, pins, language).map((group) => (
        <span key={group.label} className="bot-group-machines__chip" title={group.label === follows ? (en ? "Works on the computer hosting the group's workspace" : "在群聊的工作区所在的电脑上干活") : (en ? `Works on ${group.label}` : `在 ${group.label} 上干活`)}>
          <strong>{group.label}</strong>{group.names.join(en ? ", " : "、")}
        </span>
      ))}
    </div>
  );
}
